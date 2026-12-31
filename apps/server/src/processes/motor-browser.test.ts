import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { SectorBudgetPort, SectorBudgetStatus } from "@vanr/contract";
import type { ProcessSpec, ProcessStep } from "@vanr/core/process-spec";
import { BROWSER_HEADED_FEATURE, SECTOR_BROWSER_FEATURE } from "@vanr/core/runner-protocol";
import { type OpenDb, openDb, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "../context";
import { type DecisionPorts, resolveDecision } from "../decisions/service";
import { createWorkspace } from "../members";
import type { BrowserRunnerHub } from "../runners/browser-interventions";
import { createBrowserProfile } from "../runners/browser-profiles";
import { RunnerCallError } from "../runners/hub";
import { createSectorBrowserPort } from "./browser-runner-port";
import type { BrowserTaskInput, BrowserTaskOutcome, SectorBrowserPort } from "./browser-step";
import { draftProcess, summarize } from "./builder";
import { createProcessBrowserResumeHandler } from "./motor-browser";
import { stepExecute } from "./motor-exec";
import { stepNext } from "./motor-next";
import { riskBefore } from "./motor-policies";
import type { MotorConfig, ProcessExecutors } from "./motor-ports";
import { finishRun, latestSteps, pinnedSpec } from "./motor-read";
import { processAccess, publishProcess } from "./service";
import { simulateProcess } from "./simulate";

const {
  browserInterventions,
  browserSessions,
  decisionItems,
  domainEvents,
  knowledgePages,
  processes,
  processRuns,
  processRunSteps,
  runners,
  sectorGrants,
  sectors,
} = schema;

let opened: OpenDb | undefined;
let db: OpenDb["db"];
let ws = "";
let me: WorkspaceMember;
const ana = { id: "u_ana_browser", name: "Ana" };

const budgetStatus = (sectorId: string): SectorBudgetStatus => ({
  sectorId,
  limitUsd: 10,
  paused: false,
  period: "2026-12",
  remainingUsd: 10,
  reservedUsd: 0,
  spentUsd: 0,
});
const budget: SectorBudgetPort = {
  status: async ({ sectorId }) => budgetStatus(sectorId),
  check: async ({ sectorId }) => ({ ok: true, status: budgetStatus(sectorId) }),
};

const decisionPorts: DecisionPorts = {
  wiki: {
    writePage: async () => {
      throw new Error("unexpected wiki write");
    },
  },
  memory: {
    writePrecedent: async () => {
      throw new Error("unexpected memory write");
    },
  },
};

beforeAll(async () => {
  opened = await openDb({ kind: "pglite", dataDir: null });
  db = opened.db;
  await db.insert(schema.users).values({ ...ana, email: "ana-browser@example.com" });
  ws = (await createWorkspace(db, { name: "BrowserOps", context: "", user: ana })).workspaceId;
  me = { workspaceId: ws, userId: ana.id, role: "owner", handle: "ana" };
});

afterAll(() => opened?.close());

async function seedBrowserSector(opts?: { sites?: { pattern: string; access: "read" | "write" }[] }) {
  const sectorId = newId("sec");
  const runnerId = newId("rnr");
  await db.insert(sectors).values({
    id: sectorId,
    workspaceId: ws,
    name: `Ops ${sectorId.slice(-4)}`,
    slug: `ops-${sectorId.slice(-6)}`,
    policy: {
      browser: {
        level: "strict",
        sites: opts?.sites ?? [{ pattern: "portal.example.com", access: "write" }],
      },
    },
  });
  await db.insert(runners).values({
    id: runnerId,
    workspaceId: ws,
    name: "Solaris",
    tokenHash: `hash_${runnerId}`,
    storeKey: `key_${runnerId}`,
    pairedByUserId: ana.id,
    browser: true,
  });
  await db.insert(sectorGrants).values({
    id: newId("sgr"),
    workspaceId: ws,
    sectorId,
    resourceKind: "runner",
    resourceId: runnerId,
    mode: "use",
  });
  const profile = await createBrowserProfile(db, {
    workspaceId: ws,
    sectorId,
    runnerId,
    profileKey: `portal_${sectorId.slice(-4)}`,
    label: "Portal CRM",
    portalDomains: ["portal.example.com"],
  });
  return { sectorId, runnerId, profile };
}

async function seedOfficialPolicy(sectorId: string, policySpec: Record<string, unknown>) {
  const pageId = newId("pg");
  await db.insert(knowledgePages).values({
    id: pageId,
    workspaceId: ws,
    sectorId,
    title: "Browser Tool Policy",
    slug: `policy-${pageId}`,
    docKind: "policy",
    docStatus: "official",
    officialVersion: 1,
    policySpec: policySpec as never,
    updatedBy: { type: "person", id: ana.id } as never,
  });
  return pageId;
}

async function createRun(
  sectorId: string,
  steps: ProcessStep[],
  input: Record<string, unknown>,
  opts?: { edges?: ProcessSpec["edges"]; version?: 1 | 2 },
) {
  const processId = newId("prc");
  const spec: ProcessSpec = {
    version: opts?.version ?? 2,
    name: "Browser Process",
    triggers: [{ kind: "manual" }],
    entry: steps[0]?.id,
    steps,
    edges: opts?.edges ?? steps.slice(1).map((s, i) => ({ from: steps[i]?.id ?? "", to: s.id })),
  };
  await db
    .insert(processes)
    .values({ id: processId, workspaceId: ws, sectorId, name: spec.name, draftSpec: spec });
  const access = await processAccess(db, me, processId);
  await publishProcess(db, access, { by: ana.id, note: null, at: new Date() });
  const runId = newId("prun");
  await db.insert(processRuns).values({
    id: runId,
    workspaceId: ws,
    sectorId,
    processId,
    version: 1,
    status: "queued",
    trigger: "manual",
    input,
    startedBy: { type: "person", id: ana.id },
  });
  return { processId, runId, spec };
}

async function drive(deps: AppDeps, cfg: MotorConfig, runId: string) {
  for (let i = 0; i < 20; i++) {
    const action = await stepNext(deps, cfg, runId);
    if (action.type === "end") return action.status;
    if (action.type === "wait") return "waiting";
    await stepExecute(deps, cfg, runId, action.stepId, action.attempt);
  }
  throw new Error("motor loop exceeded guard");
}

function makeDeps(
  now: () => Date,
  opts?: { sectorBrowser?: AppDeps["sectorBrowser"]; runners?: BrowserRunnerHub },
): AppDeps {
  return {
    db,
    now,
    ...(opts?.sectorBrowser ? { sectorBrowser: opts.sectorBrowser } : {}),
    ...(opts?.runners ? { runners: opts.runners } : {}),
  } as unknown as AppDeps;
}

describe("browser_task motor execution", () => {
  test("executes browser_task with ValueBindings, persists resolved config, and propagates readExternal untrusted risk", async () => {
    const { sectorId, profile } = await seedBrowserSector();
    const calls: BrowserTaskInput[] = [];
    const seenUntrusted: boolean[] = [];

    const fakeBrowser: SectorBrowserPort = {
      async executeTask(input) {
        calls.push(input);
        return {
          kind: "completed",
          result: {
            output: { title: "Order 42", text: "Status: paid" },
            risk: { readExternal: true, sources: [input.url] },
          },
          url: input.url,
          pageFingerprint: "fp_42",
        };
      },
      verifyResume: async () => ({ ok: true }),
    };

    const executors: ProcessExecutors = {
      browser: fakeBrowser,
      agentTask: {
        async run(ctx) {
          seenUntrusted.push(ctx.untrusted);
          return { output: { summary: "ok" }, agentRunId: null };
        },
      },
    };
    const cfg: MotorConfig = { budget, executors, stepsPerSector: 4 };
    const deps = makeDeps(() => new Date());

    const { runId } = await createRun(
      sectorId,
      [
        {
          id: "prep",
          title: "Prepare",
          kind: "deterministic_code",
          config: { source: JSON.stringify({ orderCode: "ORD-42" }) },
        },
        {
          id: "browse",
          title: "Fill order form",
          kind: "browser_task",
          context: { steps: ["prep"] },
          config: {
            profileId: profile.id,
            action: "fill",
            url: { fromInput: "portalUrl" },
            selector: { fromInput: "fieldSelector", default: "#order-id" },
            text: { fromStep: "prep", path: "orderCode" },
            instructions: "Fill order reference",
            headed: false,
            timeoutMs: 12_000,
          },
        },
        {
          id: "summarize",
          title: "Summarize",
          kind: "agent_task",
          context: { steps: ["browse"] },
          config: { instructions: "Summarize browser output" },
        },
      ],
      { portalUrl: "https://portal.example.com/orders/42" },
    );

    const status = await drive(deps, cfg, runId);
    expect(status).toBe("succeeded");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      profileId: profile.id,
      action: "fill",
      url: "https://portal.example.com/orders/42",
      selector: "#order-id",
      text: "ORD-42",
      instructions: "Fill order reference",
      headed: false,
      timeoutMs: 12_000,
    });
    expect(seenUntrusted).toEqual([true]);

    const [stepRow] = await db
      .select()
      .from(processRunSteps)
      .where(and(eq(processRunSteps.runId, runId), eq(processRunSteps.stepId, "browse")));
    expect(stepRow?.input).toMatchObject({
      resolvedBrowserTask: {
        url: "https://portal.example.com/orders/42",
        selector: "#order-id",
        text: "ORD-42",
      },
    });
    expect(stepRow?.output).toMatchObject({
      title: "Order 42",
      text: "Status: paid",
      url: "https://portal.example.com/orders/42",
      pageFingerprint: "fp_42",
      _risk: { readExternal: true, externalEffect: true, sources: ["https://portal.example.com/orders/42"] },
    });

    const [completedEvent] = await db
      .select()
      .from(domainEvents)
      .where(and(eq(domainEvents.subjectId, runId), eq(domainEvents.type, "process.run_completed")));
    expect(completedEvent?.untrusted).toBe(true);
  });

  test("executes the approved action exactly once on resume for inspected submit AND fresh-session submits:true", async () => {
    const { sectorId, runnerId, profile } = await seedBrowserSector();
    let clockMs = Date.parse("2026-12-31T15:00:00.000Z");
    const now = () => new Date(clockMs);
    const ops: { op: string; args: Record<string, unknown>; idempotencyKey?: string }[] = [];
    let pageOpen = false;
    const runnerHub: BrowserRunnerHub = {
      isOnline: (id) => id === runnerId,
      has: (id, feature) =>
        id === runnerId && (feature === SECTOR_BROWSER_FEATURE || feature === BROWSER_HEADED_FEATURE),
      async call(_id, op, args, opts) {
        ops.push({ op, args, idempotencyKey: opts?.idempotencyKey });
        if (op === "browser.open") {
          pageOpen = true;
          return { ok: true, url: String(args.url), title: "Submit Page" } as never;
        }
        if (op === "browser.inspect") {
          if (!pageOpen)
            throw new RunnerCallError("not_found", "Your browser is not open; call browser_navigate first");
          return {
            allowed: true,
            url: "https://portal.example.com/submit",
            fingerprint: "fp_submit_1",
            element: {
              tag: "button",
              type: "submit",
              label: "Confirm transfer",
              role: "button",
              form: { action: "https://portal.example.com/submit", method: "post", search: false },
            },
          } as never;
        }
        if (op === "browser.act") {
          return {
            ok: true,
            url: "https://portal.example.com/receipt/99",
            title: "Receipt #99",
            text: "Transfer complete",
            fingerprint: "fp_receipt_99",
          } as never;
        }
        if (op === "browser.close") {
          pageOpen = false;
          return { closed: true } as never;
        }
        return { ok: true } as never;
      },
    };
    let deps!: AppDeps;
    const sectorBrowser = createSectorBrowserPort({
      db,
      runners: runnerHub,
      now,
      onInterventionResumed: createProcessBrowserResumeHandler(() => deps),
    });
    deps = makeDeps(now, { sectorBrowser, runners: runnerHub });
    const downstreamOutputs: Record<string, unknown>[] = [];
    const cfg: MotorConfig = {
      budget,
      executors: {
        agentTask: {
          async run(ctx) {
            downstreamOutputs.push({ untrusted: ctx.untrusted, steps: ctx.steps });
            return { output: { done: true }, agentRunId: null };
          },
        },
      },
      stepsPerSector: 4,
    };

    const { runId } = await createRun(
      sectorId,
      [
        {
          id: "submit_portal",
          title: "Confirm on portal",
          kind: "browser_task",
          config: {
            profileId: profile.id,
            action: "click",
            url: "https://portal.example.com/submit",
            selector: "button[type=submit]",
          },
        },
        {
          id: "after",
          title: "After intervention",
          kind: "agent_task",
          context: { steps: ["submit_portal"] },
          config: { instructions: "Continue after browser intervention" },
        },
      ],
      {},
    );

    expect(await drive(deps, cfg, runId)).toBe("waiting");
    const decisions = await db
      .select()
      .from(decisionItems)
      .where(and(eq(decisionItems.workspaceId, ws), eq(decisionItems.processRunId, runId)));
    expect(decisions).toHaveLength(1);
    const decision = decisions[0];
    if (!decision) throw new Error("expected decision");

    await resolveDecision(deps, decisionPorts, me, decision.id, {
      outcome: "resolved",
      choice: "approve",
      note: "Confirmed live",
    });

    expect(await drive(deps, cfg, runId)).toBe("succeeded");
    expect(ops.map((o) => o.op)).toEqual([
      "browser.open",
      "browser.inspect",
      "browser.inspect",
      "browser.act",
      "browser.close",
    ]);
    expect(ops[3]?.args).toMatchObject({
      action: "click",
      selector: "button[type=submit]",
      expect: "fp_submit_1",
    });
    expect(ops.filter((o) => o.op === "browser.act").every((o) => o.idempotencyKey === undefined)).toBe(true);
    expect(downstreamOutputs).toEqual([
      {
        untrusted: true,
        steps: {
          submit_portal: {
            url: "https://portal.example.com/receipt/99",
            title: "Receipt #99",
            text: "Transfer complete",
            pageFingerprint: "fp_receipt_99",
          },
        },
      },
    ]);

    ops.length = 0;
    pageOpen = false;
    const { runId: freshRunId } = await createRun(
      sectorId,
      [
        {
          id: "fresh_submit",
          title: "Fresh submit",
          kind: "browser_task",
          config: {
            profileId: profile.id,
            action: "click",
            url: "https://portal.example.com/submit",
            selector: "button[type=submit]",
            submits: true,
          },
        },
      ],
      {},
    );
    expect(await drive(deps, cfg, freshRunId)).toBe("waiting");
    const [freshDec] = await db
      .select()
      .from(decisionItems)
      .where(eq(decisionItems.processRunId, freshRunId));
    if (!freshDec) throw new Error("expected fresh decision");

    await resolveDecision(deps, decisionPorts, me, freshDec.id, {
      outcome: "resolved",
      choice: "approve",
      note: "Go ahead",
    });
    expect(await drive(deps, cfg, freshRunId)).toBe("succeeded");
    expect(ops.map((o) => o.op)).toEqual([
      "browser.inspect",
      "browser.inspect",
      "browser.open",
      "browser.inspect",
      "browser.act",
      "browser.close",
    ]);
    const leases = await db.select().from(browserSessions).where(eq(browserSessions.holderRunId, freshRunId));
    expect(leases.every((l) => l.state === "released")).toBe(true);
    clockMs += 1_000;
  });

  test("evaluates official tool policies live and inside business_ci gatedEffects", async () => {
    const { sectorId, profile } = await seedBrowserSector();
    const policyId = await seedOfficialPolicy(sectorId, {
      version: 1,
      appliesTo: { tools: ["browser.click"] },
      rules: [{ id: "no_click", kind: "max_effect", max: "K0", message: "No browser clicks" }],
    });
    let called = 0;
    const fakeBrowser: SectorBrowserPort = {
      async executeTask(input) {
        called++;
        return {
          kind: "completed",
          result: { output: { ok: true }, risk: { readExternal: true, sources: [input.url] } },
          url: input.url,
          pageFingerprint: null,
        };
      },
      verifyResume: async () => ({ ok: true }),
    };
    const deps = makeDeps(() => new Date());
    const cfg: MotorConfig = { budget, executors: { browser: fakeBrowser }, stepsPerSector: 4 };

    const { runId } = await createRun(
      sectorId,
      [
        {
          id: "click_step",
          title: "Click blocked",
          kind: "browser_task",
          config: {
            profileId: profile.id,
            action: "click",
            url: "https://portal.example.com/action",
            selector: "#go",
          },
        },
      ],
      {},
    );
    expect(await drive(deps, cfg, runId)).toBe("failed");
    expect(called).toBe(0);
    const [runRow] = await db.select().from(processRuns).where(eq(processRuns.id, runId));
    expect(runRow?.errorCode).toBe("process.policy_blocked");

    const { runId: ciRunId } = await createRun(
      sectorId,
      [
        {
          id: "check_ci",
          title: "Policy check",
          kind: "business_ci",
          config: { action: "Check browser action", policyPageIds: [policyId] },
        },
        {
          id: "click_step",
          title: "Click gated",
          kind: "browser_task",
          config: {
            profileId: profile.id,
            action: "click",
            url: "https://portal.example.com/action",
            selector: "#go",
          },
        },
      ],
      {},
    );
    expect(await drive(deps, cfg, ciRunId)).toBe("failed");
    expect(called).toBe(0);
    const [ciStep] = await db
      .select()
      .from(processRunSteps)
      .where(and(eq(processRunSteps.runId, ciRunId), eq(processRunSteps.stepId, "check_ci")));
    expect(ciStep?.output).toMatchObject({ errorCode: "business_ci.blocked", retryable: false });
  });

  test("does not retry ambiguous runner timeouts after dispatch and fails closed when intervention record is missing", async () => {
    const { sectorId, runnerId, profile } = await seedBrowserSector();
    let clockMs = Date.parse("2026-12-31T16:00:00.000Z");
    const now = () => new Date(clockMs);
    let actCalls = 0;
    const timeoutHub: BrowserRunnerHub = {
      isOnline: (id) => id === runnerId,
      has: (id, feature) => id === runnerId && feature === SECTOR_BROWSER_FEATURE,
      async call(_id, op) {
        if (op === "browser.open")
          return { ok: true, url: "https://portal.example.com/pay", title: "Pay" } as never;
        if (op === "browser.inspect") {
          return { allowed: true, url: "https://portal.example.com/pay", fingerprint: "fp_pay" } as never;
        }
        if (op === "browser.act") {
          actCalls++;
          throw new RunnerCallError("timeout", "Runner timed out after click");
        }
        return { closed: true } as never;
      },
    };
    const timeoutPort = createSectorBrowserPort({ db, runners: timeoutHub, now });
    const deps = makeDeps(now, { sectorBrowser: timeoutPort, runners: timeoutHub });
    const cfg: MotorConfig = { budget, executors: {}, stepsPerSector: 4 };

    const { runId: timeoutRunId } = await createRun(
      sectorId,
      [
        {
          id: "click_timeout",
          title: "Timeout click",
          kind: "browser_task",
          caps: { maxAttempts: 2 },
          config: {
            profileId: profile.id,
            action: "click",
            url: "https://portal.example.com/pay",
            selector: "#confirm",
          },
        },
      ],
      {},
    );
    expect(await drive(deps, cfg, timeoutRunId)).toBe("failed");
    expect(actCalls).toBe(1);
    const [timeoutStep] = await db
      .select()
      .from(processRunSteps)
      .where(and(eq(processRunSteps.runId, timeoutRunId), eq(processRunSteps.stepId, "click_timeout")));
    expect(timeoutStep?.output).toMatchObject({
      errorCode: "process.browser_runner_error",
      retryable: false,
    });

    const okHub: BrowserRunnerHub = {
      isOnline: (id) => id === runnerId,
      has: (id, feature) => id === runnerId && feature === SECTOR_BROWSER_FEATURE,
      async call(_id, op) {
        if (op === "browser.inspect") {
          return { allowed: true, url: "https://portal.example.com/upload", fingerprint: "fp_u" } as never;
        }
        return { closed: true } as never;
      },
    };
    const okPort = createSectorBrowserPort({ db, runners: okHub, now });
    const okDeps = makeDeps(now, { sectorBrowser: okPort, runners: okHub });

    const { runId: missingBiRunId } = await createRun(
      sectorId,
      [
        {
          id: "up",
          title: "Upload doc",
          kind: "browser_task",
          config: {
            profileId: profile.id,
            action: "upload",
            url: "https://portal.example.com/upload",
            selector: "input[type=file]",
            text: "report.pdf",
          },
        },
      ],
      {},
    );
    expect(await drive(okDeps, cfg, missingBiRunId)).toBe("waiting");
    const [dec] = await db.select().from(decisionItems).where(eq(decisionItems.processRunId, missingBiRunId));
    if (!dec?.subjectId) throw new Error("expected decision");
    await db.delete(browserInterventions).where(eq(browserInterventions.id, dec.subjectId));
    await resolveDecision(okDeps, decisionPorts, me, dec.id, {
      outcome: "resolved",
      choice: "approve",
      note: "Approve missing intervention",
    });
    expect(await drive(okDeps, cfg, missingBiRunId)).toBe("failed");
    const [missingBiRun] = await db.select().from(processRuns).where(eq(processRuns.id, missingBiRunId));
    expect(missingBiRun?.errorCode).toBe("process.browser_intervention_not_found");
    const missingBiLeases = await db
      .select()
      .from(browserSessions)
      .where(eq(browserSessions.holderRunId, missingBiRunId));
    expect(missingBiLeases.every((l) => l.state === "released")).toBe(true);
    clockMs += 1_000;
  });

  test("fails closed on post-act sensitive load, revalidates new policies on resume, and bounds stale pending claims", async () => {
    const { sectorId, runnerId, profile } = await seedBrowserSector();
    let clockMs = Date.parse("2026-12-31T18:00:00.000Z");
    const now = () => new Date(clockMs);
    let actCalls = 0;
    const postSensitiveHub: BrowserRunnerHub = {
      isOnline: (id) => id === runnerId,
      has: (id, feature) => id === runnerId && feature === SECTOR_BROWSER_FEATURE,
      async call(_id, op) {
        if (op === "browser.open")
          return { ok: true, url: "https://portal.example.com/go", title: "Go" } as never;
        if (op === "browser.inspect") {
          return { allowed: true, url: "https://portal.example.com/go", fingerprint: "fp_go" } as never;
        }
        if (op === "browser.act") {
          actCalls++;
          return {
            ok: true,
            url: "https://portal.example.com/done",
            title: "Done",
            blocked: [{ url: "https://accounts.google.com/embed", reason: "sensitive" }],
          } as never;
        }
        return { closed: true } as never;
      },
    };
    const postSensitivePort = createSectorBrowserPort({ db, runners: postSensitiveHub, now });
    const postDeps = makeDeps(now, { sectorBrowser: postSensitivePort, runners: postSensitiveHub });
    const cfg: MotorConfig = { budget, executors: {}, stepsPerSector: 4 };

    const { runId: postRunId } = await createRun(
      sectorId,
      [
        {
          id: "click_iframe",
          title: "Click leading to sensitive iframe",
          kind: "browser_task",
          config: {
            profileId: profile.id,
            action: "click",
            url: "https://portal.example.com/go",
            selector: "#go",
          },
        },
      ],
      {},
    );
    expect(await drive(postDeps, cfg, postRunId)).toBe("failed");
    expect(actCalls).toBe(1);
    const [postRun] = await db.select().from(processRuns).where(eq(processRuns.id, postRunId));
    expect(postRun?.errorCode).toBe("process.browser_post_action_sensitive");
    const postLeases = await db
      .select()
      .from(browserSessions)
      .where(eq(browserSessions.holderRunId, postRunId));
    expect(postLeases.every((l) => l.state === "released")).toBe(true);

    let resumeActCalls = 0;
    const policyHub: BrowserRunnerHub = {
      isOnline: (id) => id === runnerId,
      has: (id, feature) => id === runnerId && feature === SECTOR_BROWSER_FEATURE,
      async call(_id, op) {
        if (op === "browser.inspect") {
          return { allowed: true, url: "https://portal.example.com/submit", fingerprint: "fp_p" } as never;
        }
        if (op === "browser.act") {
          resumeActCalls++;
          return { ok: true, url: "https://portal.example.com/submit", title: "Done" } as never;
        }
        return { closed: true } as never;
      },
    };
    let policyDeps!: AppDeps;
    const policyPort = createSectorBrowserPort({
      db,
      runners: policyHub,
      now,
      onInterventionResumed: createProcessBrowserResumeHandler(() => policyDeps, {
        getConfig: () => cfg,
      }),
    });
    policyDeps = makeDeps(now, { sectorBrowser: policyPort, runners: policyHub });

    const { runId: revalRunId } = await createRun(
      sectorId,
      [
        {
          id: "sub",
          title: "Submit later blocked",
          kind: "browser_task",
          config: {
            profileId: profile.id,
            action: "click",
            url: "https://portal.example.com/submit",
            selector: "#send",
            submits: true,
          },
        },
      ],
      {},
    );
    expect(await drive(policyDeps, cfg, revalRunId)).toBe("waiting");
    const [revalDec] = await db
      .select()
      .from(decisionItems)
      .where(eq(decisionItems.processRunId, revalRunId));
    if (!revalDec) throw new Error("expected decision");
    await seedOfficialPolicy(sectorId, {
      version: 1,
      appliesTo: { tools: ["browser.click"] },
      rules: [{ id: "deny_after_pause", kind: "max_effect", max: "K0", message: "Clicks blocked now" }],
    });
    await resolveDecision(policyDeps, decisionPorts, me, revalDec.id, {
      outcome: "resolved",
      choice: "approve",
      note: "Approve",
    });
    expect(await drive(policyDeps, cfg, revalRunId)).toBe("failed");
    expect(resumeActCalls).toBe(0);
    const [revalRun] = await db.select().from(processRuns).where(eq(processRuns.id, revalRunId));
    expect(revalRun?.errorCode).toBe("process.policy_blocked");

    const { runId: staleRunId } = await createRun(
      sectorId,
      [
        {
          id: "stale_step",
          title: "Stale pending claim",
          kind: "browser_task",
          config: {
            profileId: profile.id,
            action: "upload",
            url: "https://portal.example.com/submit",
            selector: "input[type=file]",
            text: "doc.pdf",
          },
        },
      ],
      {},
    );
    const rawPort = createSectorBrowserPort({ db, runners: policyHub, now });
    const rawDeps = makeDeps(now, { sectorBrowser: rawPort, runners: policyHub });
    expect(await drive(rawDeps, cfg, staleRunId)).toBe("waiting");
    const [staleDec] = await db
      .select()
      .from(decisionItems)
      .where(eq(decisionItems.processRunId, staleRunId));
    if (!staleDec) throw new Error("expected decision");
    const [staleBi] = await db
      .select()
      .from(browserInterventions)
      .where(eq(browserInterventions.processRunId, staleRunId));
    await resolveDecision(rawDeps, decisionPorts, me, staleDec.id, {
      outcome: "resolved",
      choice: "approve",
      note: "Approve",
    });
    if (staleBi?.leaseId) {
      await db
        .update(browserSessions)
        .set({ state: "active", releasedAt: null, expiresAt: new Date(clockMs + 120_000) })
        .where(eq(browserSessions.id, staleBi.leaseId));
    }
    await db.insert(schema.effectKeys).values({
      key: `process:${staleRunId}:stale_step`,
      workspaceId: ws,
      tool: "browser.upload",
      runId: staleRunId,
      status: "pending",
      output: {
        content: JSON.stringify({
          phase: "approved_executing",
          ownerId: "replica_other",
          leaseId: staleBi?.leaseId ?? null,
          expiresAt: new Date(clockMs + 90_000).toISOString(),
        }),
        isError: false,
      },
      createdAt: new Date(clockMs),
    });
    clockMs += 55_000;
    expect(await drive(rawDeps, cfg, staleRunId)).toBe("waiting");
    clockMs += 40_000;
    expect(await drive(rawDeps, cfg, staleRunId)).toBe("failed");
    const [staleRun] = await db.select().from(processRuns).where(eq(processRuns.id, staleRunId));
    expect(staleRun?.errorCode).toBe("process.effect_unknown");
  });

  test("releases leased profiles on run cancellation and failed page verification, and preserves Flag C for bound sensitive URLs", async () => {
    const { sectorId, runnerId, profile } = await seedBrowserSector();
    let clockMs = Date.parse("2026-12-31T17:00:00.000Z");
    const now = () => new Date(clockMs);
    let fingerprint = "fp_orig";
    const closeOps: string[] = [];
    const hub: BrowserRunnerHub = {
      isOnline: (id) => id === runnerId,
      has: (id, feature) => id === runnerId && feature === SECTOR_BROWSER_FEATURE,
      async call(_id, op, args) {
        if (op === "browser.inspect") {
          return { allowed: true, url: "https://portal.example.com/upload", fingerprint } as never;
        }
        if (op === "browser.close") {
          closeOps.push(String(args.leaseOwner));
          return { closed: true } as never;
        }
        return { ok: true, url: "https://portal.example.com/upload", title: "Upload" } as never;
      },
    };
    const sectorBrowser = createSectorBrowserPort({ db, runners: hub, now });
    const deps = makeDeps(now, { sectorBrowser, runners: hub });
    const cfg: MotorConfig = { budget, executors: {}, stepsPerSector: 4 };

    const { runId: cancelRunId } = await createRun(
      sectorId,
      [
        {
          id: "up",
          title: "Upload doc",
          kind: "browser_task",
          config: {
            profileId: profile.id,
            action: "upload",
            url: "https://portal.example.com/upload",
            selector: "input[type=file]",
            text: "a.pdf",
          },
        },
      ],
      {},
    );
    expect(await drive(deps, cfg, cancelRunId)).toBe("waiting");
    const [cancelRun] = await db.select().from(processRuns).where(eq(processRuns.id, cancelRunId));
    if (!cancelRun) throw new Error("expected run");
    await finishRun(deps, cancelRun, "canceled", { errorCode: "process.canceled", error: "Canceled" });

    const cancelInts = await db
      .select()
      .from(browserInterventions)
      .where(eq(browserInterventions.processRunId, cancelRunId));
    expect(cancelInts[0]?.status).toBe("canceled");
    const cancelLeases = await db
      .select()
      .from(browserSessions)
      .where(eq(browserSessions.holderRunId, cancelRunId));
    expect(cancelLeases.every((l) => l.state === "released")).toBe(true);
    expect(closeOps.length).toBeGreaterThanOrEqual(1);

    const { runId: changedRunId } = await createRun(
      sectorId,
      [
        {
          id: "up",
          title: "Upload doc",
          kind: "browser_task",
          config: {
            profileId: profile.id,
            action: "upload",
            url: "https://portal.example.com/upload",
            selector: "input[type=file]",
            text: "b.pdf",
          },
        },
      ],
      {},
    );
    expect(await drive(deps, cfg, changedRunId)).toBe("waiting");
    const [changedDec] = await db
      .select()
      .from(decisionItems)
      .where(eq(decisionItems.processRunId, changedRunId));
    if (!changedDec) throw new Error("expected decision");
    fingerprint = "fp_tampered";
    await resolveDecision(deps, decisionPorts, me, changedDec.id, {
      outcome: "resolved",
      choice: "approve",
      note: "Approved",
    });
    expect(await drive(deps, cfg, changedRunId)).toBe("failed");
    const [changedRun] = await db.select().from(processRuns).where(eq(processRuns.id, changedRunId));
    expect(changedRun?.errorCode).toBe("process.browser_page_changed");
    const changedLeases = await db
      .select()
      .from(browserSessions)
      .where(eq(browserSessions.holderRunId, changedRunId));
    expect(changedLeases.every((l) => l.state === "released")).toBe(true);

    const fakeSensitiveBrowser: SectorBrowserPort = {
      async executeTask(input) {
        return {
          kind: "completed",
          result: { output: { title: "Account" }, risk: { readExternal: true, sources: [input.url] } },
          url: input.url,
          pageFingerprint: null,
        };
      },
      verifyResume: async () => ({ ok: true }),
    };
    const { runId: sensRunId } = await createRun(
      sectorId,
      [
        {
          id: "sens_read",
          title: "Read sensitive bound URL",
          kind: "browser_task",
          config: {
            profileId: profile.id,
            action: "read",
            url: { fromInput: "url" },
          },
        },
      ],
      { url: "https://accounts.google.com/profile" },
    );
    const sensCfg: MotorConfig = { budget, executors: { browser: fakeSensitiveBrowser }, stepsPerSector: 4 };
    expect(await drive(makeDeps(now), sensCfg, sensRunId)).toBe("succeeded");
    const [sensRun] = await db.select().from(processRuns).where(eq(processRuns.id, sensRunId));
    if (!sensRun) throw new Error("expected run");
    const sensSpec = await pinnedSpec(db, sensRun);
    if (!sensSpec) throw new Error("expected spec");
    const reconstructed = await riskBefore(
      makeDeps(now),
      sensCfg,
      sensRun,
      sensSpec,
      await latestSteps(db, sensRun),
    );
    expect(reconstructed.flags.has("A")).toBe(true);
    expect(reconstructed.flags.has("C")).toBe(true);
    clockMs += 1_000;
  });

  test("marks terminal policy/feature refusals non-retryable and retries pre-dispatch slot refusals", async () => {
    const { sectorId, profile } = await seedBrowserSector({
      sites: [{ pattern: "allowed.example.com", access: "read" }],
    });
    const now = () => new Date();
    const runnerHub: BrowserRunnerHub = {
      isOnline: () => true,
      has: (_id, feature) => feature === SECTOR_BROWSER_FEATURE,
      call: async () => ({ ok: true }) as never,
    };
    const sectorBrowser = createSectorBrowserPort({ db, runners: runnerHub, now });
    const deps = makeDeps(now, { sectorBrowser, runners: runnerHub });
    const cfg: MotorConfig = { budget, executors: {}, stepsPerSector: 4 };

    const { runId: blockedRunId } = await createRun(
      sectorId,
      [
        {
          id: "blocked",
          title: "Blocked site",
          kind: "browser_task",
          caps: { maxAttempts: 3 },
          config: {
            profileId: profile.id,
            action: "read",
            url: "https://evil.example.com/secret",
          },
        },
      ],
      {},
    );
    expect(await drive(deps, cfg, blockedRunId)).toBe("failed");
    const blockedAttempts = await db
      .select()
      .from(processRunSteps)
      .where(and(eq(processRunSteps.runId, blockedRunId), eq(processRunSteps.stepId, "blocked")));
    expect(blockedAttempts).toHaveLength(1);
    expect(blockedAttempts[0]?.output).toMatchObject({
      errorCode: "process.browser_site_not_allowed",
      retryable: false,
    });

    let calls = 0;
    const flakyBrowser: SectorBrowserPort = {
      async executeTask(input): Promise<BrowserTaskOutcome> {
        calls++;
        if (calls === 1) return { kind: "refused", code: "no_slot", message: "No browser slot free" };
        return {
          kind: "completed",
          result: { output: { ok: true }, risk: { readExternal: true, sources: [input.url] } },
          url: input.url,
          pageFingerprint: null,
        };
      },
      verifyResume: async () => ({ ok: true }),
    };
    const { runId: retryRunId } = await createRun(
      sectorId,
      [
        {
          id: "flaky",
          title: "Transient slot",
          kind: "browser_task",
          caps: { maxAttempts: 2 },
          config: { profileId: profile.id, action: "read", url: "https://allowed.example.com/home" },
        },
      ],
      {},
    );
    const flakyCfg: MotorConfig = { budget, executors: { browser: flakyBrowser }, stepsPerSector: 4 };
    expect(await drive(makeDeps(now), flakyCfg, retryRunId)).toBe("succeeded");
    expect(calls).toBe(2);
  });
});

describe("browser_task simulate, routing parity, and builder", () => {
  test("simulateProcess resolves bindings, estimates effect, matches live routing, and raises Flag A", async () => {
    const { sectorId, profile } = await seedBrowserSector();
    const spec: ProcessSpec = {
      version: 2,
      name: "Sim Browser",
      triggers: [{ kind: "manual" }],
      entry: "read_base",
      steps: [
        { id: "read_base", title: "Read base", kind: "query_base", config: { baseId: "base_1" } },
        {
          id: "open_portal",
          title: "Open portal",
          kind: "browser_task",
          config: {
            profileId: profile.id,
            action: "read",
            url: { fromInput: "url" },
            headed: true,
          },
        },
        {
          id: "notify",
          title: "Notify Slack",
          kind: "connector_action",
          config: { service: "slack", action: "post", effect: "K2", input: { channel: "#ops" } },
        },
        {
          id: "when_done_branch",
          title: "Labeled done branch",
          kind: "deterministic_code",
          config: { source: "{}" },
        },
      ],
      edges: [
        { from: "read_base", to: "open_portal" },
        { from: "open_portal", to: "notify" },
        { from: "open_portal", to: "when_done_branch", when: "done" },
      ],
    };

    const sim = simulateProcess({
      spec,
      input: { url: "https://portal.example.com/status" },
      allowedServices: ["slack"],
    });
    expect(sim.status).toBe("succeeded");
    expect(sim.output.open_portal).toMatchObject({
      simulated: true,
      effect: "K0",
      decision: "allow",
      readExternal: true,
      profileId: profile.id,
      action: "read",
      url: "https://portal.example.com/status",
      headed: true,
    });
    expect(sim.output.open_portal).not.toHaveProperty("outcome");
    expect(sim.steps.find((s) => s.stepId === "when_done_branch")?.status).toBe("skipped");
    expect(sim.wouldDo).toEqual([
      { tool: "browser.read", title: "Open portal", effect: "K0", decision: "allow" },
      { tool: "slack.post", title: "Notify Slack", effect: "K2", decision: "ask" },
    ]);

    const fakeBrowser: SectorBrowserPort = {
      executeTask: async (input) => ({
        kind: "completed",
        result: { output: { title: "OK" }, risk: { readExternal: true, sources: [input.url] } },
        url: input.url,
        pageFingerprint: null,
      }),
      verifyResume: async () => ({ ok: true }),
    };
    const { runId } = await createRun(
      sectorId,
      [
        {
          id: "open_portal",
          title: "Open portal",
          kind: "browser_task",
          config: { profileId: profile.id, action: "read", url: "https://portal.example.com/status" },
        },
        {
          id: "when_done_branch",
          title: "Labeled done branch",
          kind: "deterministic_code",
          config: { source: "{}" },
        },
      ],
      {},
      { edges: [{ from: "open_portal", to: "when_done_branch", when: "done" }] },
    );
    expect(
      await drive(
        makeDeps(() => new Date()),
        { budget, executors: { browser: fakeBrowser }, stepsPerSector: 4 },
        runId,
      ),
    ).toBe("succeeded");
    const [branchRow] = await db
      .select()
      .from(processRunSteps)
      .where(and(eq(processRunSteps.runId, runId), eq(processRunSteps.stepId, "when_done_branch")));
    expect(branchRow?.status).toBe("skipped");
  });

  test("simulateProcess marks sensitive/submits browser_task as K3 ask and fails on invalid bound URL", () => {
    const spec: ProcessSpec = {
      version: 2,
      name: "Submit portal",
      triggers: [{ kind: "manual" }],
      entry: "submit",
      steps: [
        {
          id: "submit",
          title: "Submit form",
          kind: "browser_task",
          config: {
            profileId: "bprof_1",
            action: "click",
            url: { fromInput: "url" },
            selector: "#confirm",
            submits: true,
          },
        },
      ],
      edges: [],
    };
    const ok = simulateProcess({ spec, input: { url: "https://portal.example.com/pay" } });
    expect(ok.status).toBe("succeeded");
    expect(ok.wouldDo).toEqual([
      { tool: "browser.click", title: "Submit form", effect: "K3", decision: "ask" },
    ]);

    const bad = simulateProcess({ spec, input: { url: "file:///etc/passwd" } });
    expect(bad.status).toBe("failed");
    expect(bad.steps[0]?.error).toContain("http or https");
  });

  test("builder includes browser_task instructions and summarizes EN and PT", async () => {
    let seenInstructions = "";
    const drafted = await draftProcess({
      description: "Read the supplier portal",
      language: "en",
      completer: async ({ instructions }) => {
        seenInstructions = instructions;
        return JSON.stringify({
          version: 2,
          name: "Supplier check",
          triggers: [{ kind: "manual" }],
          entry: "check_portal",
          steps: [
            {
              id: "check_portal",
              title: "Check portal",
              kind: "browser_task",
              config: {
                profileId: "bprof_1",
                action: "read",
                url: { fromInput: "url" },
              },
            },
          ],
          edges: [],
        });
      },
    });
    expect(seenInstructions).toContain("browser_task");
    expect(drafted.source).toBe("model");
    expect(drafted.issues).toEqual([]);
    expect(summarize(drafted.spec, "en")).toContain("browser task");
    expect(summarize(drafted.spec, "pt")).toContain("tarefa de navegador");
  });

  test("R3 regressions: origin shift, K3 policy escalation, approved sensitive load, WAL crash recovery, consecutive profile release, and oversized output", async () => {
    const { sectorId, runnerId, profile } = await seedBrowserSector();
    const clockMs = Date.parse("2026-12-31T18:30:00.000Z");
    const now = () => new Date(clockMs);
    const cfg: MotorConfig = { budget, executors: {}, stepsPerSector: 4 };

    let originActCalls = 0;
    const originHub: BrowserRunnerHub = {
      isOnline: (id) => id === runnerId,
      has: (id, f) => id === runnerId && f === SECTOR_BROWSER_FEATURE,
      async call(_id, op) {
        if (op === "browser.inspect") throw new RunnerCallError("not_found", "No open browser session");
        if (op === "browser.open") {
          return { ok: true, url: "https://other.example.com/submit", title: "Other" } as never;
        }
        if (op === "browser.act") {
          originActCalls++;
          return { ok: true, url: "https://other.example.com/submit", title: "Acted" } as never;
        }
        return { closed: true } as never;
      },
    };
    let originDeps!: AppDeps;
    const originPort = createSectorBrowserPort({
      db,
      runners: originHub,
      now,
      onInterventionResumed: createProcessBrowserResumeHandler(() => originDeps, { getConfig: () => cfg }),
    });
    originDeps = makeDeps(now, { sectorBrowser: originPort, runners: originHub });
    const { runId: originRunId } = await createRun(
      sectorId,
      [
        {
          id: "sub_origin",
          title: "Submit origin check",
          kind: "browser_task",
          config: {
            profileId: profile.id,
            action: "click",
            url: "https://portal.example.com/submit",
            selector: "#send",
            submits: true,
          },
        },
      ],
      {},
    );
    expect(await drive(originDeps, cfg, originRunId)).toBe("waiting");
    const [originDec] = await db
      .select()
      .from(decisionItems)
      .where(eq(decisionItems.processRunId, originRunId));
    if (!originDec) throw new Error("expected origin decision");
    await resolveDecision(originDeps, decisionPorts, me, originDec.id, {
      outcome: "resolved",
      choice: "approve",
      note: "Approve",
    });
    expect(await drive(originDeps, cfg, originRunId)).toBe("failed");
    expect(originActCalls).toBe(0);
    const [originRun] = await db.select().from(processRuns).where(eq(processRuns.id, originRunId));
    expect(originRun?.errorCode).toBe("process.browser_site_not_allowed");
    expect(originRun?.error).toContain("different origin");

    let escActCalls = 0;
    const escHub: BrowserRunnerHub = {
      isOnline: (id) => id === runnerId,
      has: (id, f) => id === runnerId && f === SECTOR_BROWSER_FEATURE,
      async call(_id, op) {
        if (op === "browser.open") {
          return { ok: true, url: "https://portal.example.com/form", title: "Form" } as never;
        }
        if (op === "browser.inspect") {
          return {
            allowed: true,
            url: "https://portal.example.com/form",
            fingerprint: "fp_esc",
            element: { tag: "button", type: "submit", label: "Send", submit: true },
          } as never;
        }
        if (op === "browser.act") {
          escActCalls++;
          return { ok: true, url: "https://portal.example.com/form", title: "Sent" } as never;
        }
        return { closed: true } as never;
      },
    };
    let escDeps!: AppDeps;
    const escPort = createSectorBrowserPort({
      db,
      runners: escHub,
      now,
      onInterventionResumed: createProcessBrowserResumeHandler(() => escDeps, { getConfig: () => cfg }),
    });
    escDeps = makeDeps(now, { sectorBrowser: escPort, runners: escHub });
    const { runId: escRunId } = await createRun(
      sectorId,
      [
        {
          id: "esc_click",
          title: "Click submit button",
          kind: "browser_task",
          config: {
            profileId: profile.id,
            action: "click",
            url: "https://portal.example.com/form",
            selector: "button",
          },
        },
      ],
      {},
    );
    expect(await drive(escDeps, cfg, escRunId)).toBe("waiting");
    const [escDec] = await db.select().from(decisionItems).where(eq(decisionItems.processRunId, escRunId));
    if (!escDec) throw new Error("expected escalation decision");
    expect(escDec.effect).toBe("K3");
    await seedOfficialPolicy(sectorId, {
      version: 1,
      appliesTo: { tools: ["browser.click"] },
      rules: [{ id: "cap_k2", kind: "max_effect", max: "K2", message: "No K3 clicks" }],
    });
    await resolveDecision(escDeps, decisionPorts, me, escDec.id, {
      outcome: "resolved",
      choice: "approve",
      note: "Approve escalated",
    });
    expect(await drive(escDeps, cfg, escRunId)).toBe("failed");
    expect(escActCalls).toBe(0);
    const [escRun] = await db.select().from(processRuns).where(eq(processRuns.id, escRunId));
    expect(escRun?.errorCode).toBe("process.policy_blocked");

    const {
      sectorId: cleanSectorId,
      runnerId: cleanRunnerId,
      profile: cleanProfile,
    } = await seedBrowserSector();
    const sensHub: BrowserRunnerHub = {
      isOnline: (id) => id === cleanRunnerId,
      has: (id, f) => id === cleanRunnerId && f === SECTOR_BROWSER_FEATURE,
      async call(_id, op) {
        if (op === "browser.inspect") {
          return { allowed: true, url: "https://portal.example.com/pay", fingerprint: "fp_s" } as never;
        }
        if (op === "browser.act") {
          return {
            ok: true,
            url: "https://portal.example.com/pay",
            title: "Paid",
            blocked: [{ url: "https://acesso.gov.br/iframe", reason: "sensitive" }],
          } as never;
        }
        return { closed: true } as never;
      },
    };
    let sensDeps!: AppDeps;
    const sensPort = createSectorBrowserPort({
      db,
      runners: sensHub,
      now,
      onInterventionResumed: createProcessBrowserResumeHandler(() => sensDeps, { getConfig: () => cfg }),
    });
    sensDeps = makeDeps(now, { sectorBrowser: sensPort, runners: sensHub });
    const { runId: sensRunId } = await createRun(
      cleanSectorId,
      [
        {
          id: "sens_act",
          title: "Approved sensitive iframe",
          kind: "browser_task",
          config: {
            profileId: cleanProfile.id,
            action: "click",
            url: "https://portal.example.com/pay",
            selector: "#pay",
            submits: true,
          },
        },
      ],
      {},
    );
    expect(await drive(sensDeps, cfg, sensRunId)).toBe("waiting");
    const [sensDec] = await db.select().from(decisionItems).where(eq(decisionItems.processRunId, sensRunId));
    if (!sensDec) throw new Error("expected sensitive decision");
    await resolveDecision(sensDeps, decisionPorts, me, sensDec.id, {
      outcome: "resolved",
      choice: "approve",
      note: "Approve",
    });
    expect(await drive(sensDeps, cfg, sensRunId)).toBe("failed");
    const [sensRun] = await db.select().from(processRuns).where(eq(processRuns.id, sensRunId));
    expect(sensRun?.errorCode).toBe("process.browser_site_not_allowed");

    const seqOps: string[] = [];
    const seqHub: BrowserRunnerHub = {
      isOnline: (id) => id === cleanRunnerId,
      has: (id, f) => id === cleanRunnerId && f === SECTOR_BROWSER_FEATURE,
      async call(_id, op) {
        seqOps.push(op);
        if (op === "browser.inspect") {
          return { allowed: true, url: "https://portal.example.com/step1", fingerprint: "fp_seq" } as never;
        }
        if (op === "browser.close") return { closed: true } as never;
        return { ok: true, url: "https://portal.example.com/step2", title: "Step Done" } as never;
      },
    };
    let seqDeps!: AppDeps;
    let wakeSawReleasedLease = false;
    const seqPort = createSectorBrowserPort({
      db,
      runners: seqHub,
      now,
      onInterventionResumed: createProcessBrowserResumeHandler(() => seqDeps, {
        getConfig: () => cfg,
        wakeRun: async (rid) => {
          const leases = await db.select().from(browserSessions).where(eq(browserSessions.holderRunId, rid));
          wakeSawReleasedLease = leases.every((l) => l.state === "released");
        },
      }),
    });
    seqDeps = makeDeps(now, { sectorBrowser: seqPort, runners: seqHub });
    const { runId: seqRunId } = await createRun(
      cleanSectorId,
      [
        {
          id: "s1",
          title: "Step 1 submit",
          kind: "browser_task",
          config: {
            profileId: cleanProfile.id,
            action: "click",
            url: "https://portal.example.com/step1",
            selector: "#go",
            submits: true,
          },
        },
        {
          id: "s2",
          title: "Step 2 read same profile",
          kind: "browser_task",
          config: {
            profileId: cleanProfile.id,
            action: "read",
            url: "https://portal.example.com/step2",
          },
        },
      ],
      {},
      { edges: [{ from: "s1", to: "s2" }] },
    );
    expect(await drive(seqDeps, cfg, seqRunId)).toBe("waiting");
    const [seqDec] = await db.select().from(decisionItems).where(eq(decisionItems.processRunId, seqRunId));
    if (!seqDec) throw new Error("expected seq decision");
    await resolveDecision(seqDeps, decisionPorts, me, seqDec.id, {
      outcome: "resolved",
      choice: "approve",
      note: "Approve seq",
    });
    expect(wakeSawReleasedLease).toBe(true);
    expect(await drive(seqDeps, cfg, seqRunId)).toBe("succeeded");

    const bigHub: BrowserRunnerHub = {
      isOnline: (id) => id === cleanRunnerId,
      has: (id, f) => id === cleanRunnerId && f === SECTOR_BROWSER_FEATURE,
      async call(_id, op) {
        if (op === "browser.close") return { closed: true } as never;
        return {
          ok: true,
          url: "https://portal.example.com/big",
          title: "Big",
          text: "x".repeat(300_000),
        } as never;
      },
    };
    const bigPort = createSectorBrowserPort({ db, runners: bigHub, now });
    const bigDeps = makeDeps(now, { sectorBrowser: bigPort, runners: bigHub });
    const { runId: bigRunId } = await createRun(
      cleanSectorId,
      [
        {
          id: "big_read",
          title: "Huge page",
          kind: "browser_task",
          config: {
            profileId: cleanProfile.id,
            action: "read",
            url: "https://portal.example.com/big",
          },
        },
      ],
      {},
    );
    expect(await drive(bigDeps, cfg, bigRunId)).toBe("failed");
    const [bigKey] = await db
      .select()
      .from(schema.effectKeys)
      .where(eq(schema.effectKeys.key, `process:${bigRunId}:big_read`));
    expect(bigKey?.status).toBe("failed");
    const [bigRun] = await db.select().from(processRuns).where(eq(processRuns.id, bigRunId));
    expect(bigRun?.errorCode).toBe("process.output_too_large");

    const crashHub: BrowserRunnerHub = {
      isOnline: (id) => id === cleanRunnerId,
      has: (id, f) => id === cleanRunnerId && f === SECTOR_BROWSER_FEATURE,
      async call(_id, op) {
        if (op === "browser.close") return { closed: true } as never;
        return { ok: true, url: "https://portal.example.com/crash", title: "Crash" } as never;
      },
    };
    const crashPort = createSectorBrowserPort({ db, runners: crashHub, now });
    const crashDeps = makeDeps(now, { sectorBrowser: crashPort, runners: crashHub });
    const { runId: crashRunId } = await createRun(
      cleanSectorId,
      [
        {
          id: "crash_step",
          title: "Crash recovery",
          kind: "browser_task",
          config: {
            profileId: cleanProfile.id,
            action: "click",
            url: "https://portal.example.com/crash",
            selector: "#go",
            submits: true,
          },
        },
      ],
      {},
    );
    expect(await drive(crashDeps, cfg, crashRunId)).toBe("waiting");
    await db
      .update(processRunSteps)
      .set({ status: "running", decisionItemId: null })
      .where(eq(processRunSteps.runId, crashRunId));
    await db
      .update(processRuns)
      .set({ status: "running", wait: null, waitUntil: null })
      .where(eq(processRuns.id, crashRunId));
    const existingLogs = await db
      .select()
      .from(schema.browserLogEntries)
      .where(eq(schema.browserLogEntries.processRunId, crashRunId));
    expect(existingLogs).toHaveLength(0);
    await db.insert(schema.effectKeys).values({
      key: `process:${crashRunId}:crash_step`,
      workspaceId: ws,
      tool: "browser.click",
      runId: crashRunId,
      status: "pending",
      output: {
        content: JSON.stringify({ phase: "dispatched", dispatched: true }),
        isError: false,
      },
      createdAt: new Date(clockMs),
    });
    expect(await drive(crashDeps, cfg, crashRunId)).toBe("failed");
    const [crashRun] = await db.select().from(processRuns).where(eq(processRuns.id, crashRunId));
    expect(crashRun?.errorCode).toBe("process.browser_post_action_sensitive");
    const [crashKey] = await db
      .select()
      .from(schema.effectKeys)
      .where(eq(schema.effectKeys.key, `process:${crashRunId}:crash_step`));
    expect(crashKey?.status).toBe("failed");
  });

  test("R4 regressions: fresh-session K2->K3 escalation blocked, canceled/expired execution cannot dispatch or overwrite failed key, and concurrent settlement waits for delayed browser.close", async () => {
    const { sectorId, runnerId, profile } = await seedBrowserSector();
    let clockMs = Date.parse("2026-12-31T19:00:00.000Z");
    const now = () => new Date(clockMs);
    const cfg: MotorConfig = { budget, executors: {}, stepsPerSector: 4 };

    await seedOfficialPolicy(sectorId, {
      version: 1,
      appliesTo: { tools: ["browser.click"] },
      rules: [
        { id: "cap_k2", kind: "max_effect", max: "K2", message: "Clicks above K2 are forbidden" },
        {
          id: "need_ticket",
          kind: "compare",
          left: { fact: "ticket_ok" },
          op: "==",
          right: { value: 1 },
          message: "Need ticket evidence",
        },
      ],
    });
    let escActCalls = 0;
    let escOpen = false;
    const escHub: BrowserRunnerHub = {
      isOnline: (id) => id === runnerId,
      has: (id, f) => id === runnerId && f === SECTOR_BROWSER_FEATURE,
      async call(_id, op) {
        if (op === "browser.open") {
          escOpen = true;
          return { ok: true, url: "https://portal.example.com/form", title: "Form" } as never;
        }
        if (op === "browser.inspect") {
          if (!escOpen) throw new RunnerCallError("not_found", "No open browser session");
          return {
            allowed: true,
            url: "https://portal.example.com/form",
            fingerprint: "fp_fresh_esc",
            element: {
              tag: "button",
              type: "submit",
              label: "Continue",
              submits: true,
              form: { method: "post" },
            },
          } as never;
        }
        if (op === "browser.act") {
          escActCalls++;
          return { ok: true, url: "https://portal.example.com/form", title: "Posted" } as never;
        }
        if (op === "browser.close") {
          escOpen = false;
          return { closed: true } as never;
        }
        return { ok: true } as never;
      },
    };
    let escDeps!: AppDeps;
    const escPort = createSectorBrowserPort({
      db,
      runners: escHub,
      now,
      onInterventionResumed: createProcessBrowserResumeHandler(() => escDeps, { getConfig: () => cfg }),
    });
    escDeps = makeDeps(now, { sectorBrowser: escPort, runners: escHub });
    const { runId: escRunId } = await createRun(
      sectorId,
      [
        {
          id: "k2_escalated",
          title: "K2 click that inspects as POST submit",
          kind: "browser_task",
          config: {
            profileId: profile.id,
            action: "click",
            url: "https://portal.example.com/form",
            selector: "button",
          },
        },
      ],
      {},
    );
    expect(await drive(escDeps, cfg, escRunId)).toBe("waiting");
    const [escDec] = await db.select().from(decisionItems).where(eq(decisionItems.processRunId, escRunId));
    if (!escDec) throw new Error("expected decision");
    expect(escDec.effect).toBe("K2");
    await resolveDecision(escDeps, decisionPorts, me, escDec.id, {
      outcome: "resolved",
      choice: "approve",
      note: "Approve K2",
    });
    expect(await drive(escDeps, cfg, escRunId)).toBe("failed");
    expect(escActCalls).toBe(0);
    const [escRun] = await db.select().from(processRuns).where(eq(processRuns.id, escRunId));
    expect(escRun?.errorCode).toBe("process.policy_blocked");

    const { sectorId: s2, runnerId: r2, profile: p2 } = await seedBrowserSector();
    let cancelActCalls = 0;
    let releaseOpen!: () => void;
    const openStarted = new Promise<void>((r) => {
      releaseOpen = r;
    });
    let unblockOpen!: () => void;
    const openGate = new Promise<void>((r) => {
      unblockOpen = r;
    });
    const cancelHub: BrowserRunnerHub = {
      isOnline: (id) => id === r2,
      has: (id, f) => id === r2 && f === SECTOR_BROWSER_FEATURE,
      async call(_id, op) {
        if (op === "browser.inspect") throw new RunnerCallError("not_found", "No open browser session");
        if (op === "browser.open") {
          releaseOpen();
          await openGate;
          return { ok: true, url: "https://portal.example.com/cancel", title: "Cancel" } as never;
        }
        if (op === "browser.act") {
          cancelActCalls++;
          return { ok: true, url: "https://portal.example.com/cancel", title: "Acted" } as never;
        }
        return { closed: true } as never;
      },
    };
    let cancelDeps!: AppDeps;
    const cancelPort = createSectorBrowserPort({
      db,
      runners: cancelHub,
      now,
      onInterventionResumed: createProcessBrowserResumeHandler(() => cancelDeps, { getConfig: () => cfg }),
    });
    cancelDeps = makeDeps(now, { sectorBrowser: cancelPort, runners: cancelHub });
    const { runId: cancelRunId } = await createRun(
      s2,
      [
        {
          id: "cancel_mid",
          title: "Cancel during open",
          kind: "browser_task",
          config: {
            profileId: p2.id,
            action: "click",
            url: "https://portal.example.com/cancel",
            selector: "#go",
            submits: true,
          },
        },
      ],
      {},
    );
    expect(await drive(cancelDeps, cfg, cancelRunId)).toBe("waiting");
    const [cancelDec] = await db
      .select()
      .from(decisionItems)
      .where(eq(decisionItems.processRunId, cancelRunId));
    if (!cancelDec) throw new Error("expected cancel decision");
    const resolvePromise = resolveDecision(cancelDeps, decisionPorts, me, cancelDec.id, {
      outcome: "resolved",
      choice: "approve",
      note: "Approve",
    });
    await openStarted;
    const [liveRun] = await db.select().from(processRuns).where(eq(processRuns.id, cancelRunId));
    if (!liveRun) throw new Error("expected run");
    await finishRun(cancelDeps, liveRun, "canceled", {
      errorCode: "process.canceled",
      error: "Canceled while opening",
    });
    unblockOpen();
    await resolvePromise;
    expect(cancelActCalls).toBe(0);
    const activeLeasesAfterCancel = await db
      .select()
      .from(browserSessions)
      .where(eq(browserSessions.holderRunId, cancelRunId));
    expect(activeLeasesAfterCancel.every((l) => l.state === "released")).toBe(true);

    let markCloseStarted!: () => void;
    const closeStarted = new Promise<void>((r) => {
      markCloseStarted = r;
    });
    let unblockClose!: () => void;
    const closeGate = new Promise<void>((r) => {
      unblockClose = r;
    });
    let delayNextClose = false;
    const raceHub: BrowserRunnerHub = {
      isOnline: (id) => id === r2,
      has: (id, f) => id === r2 && f === SECTOR_BROWSER_FEATURE,
      async call(_id, op) {
        if (op === "browser.inspect") {
          return { allowed: true, url: "https://portal.example.com/step1", fingerprint: "fp_r" } as never;
        }
        if (op === "browser.close") {
          if (delayNextClose) {
            delayNextClose = false;
            markCloseStarted();
            await closeGate;
          }
          return { closed: true } as never;
        }
        return { ok: true, url: "https://portal.example.com/step1", title: "OK" } as never;
      },
    };
    let raceDeps!: AppDeps;
    const racePort = createSectorBrowserPort({
      db,
      runners: raceHub,
      now,
      onInterventionResumed: createProcessBrowserResumeHandler(() => raceDeps, { getConfig: () => cfg }),
    });
    raceDeps = makeDeps(now, { sectorBrowser: racePort, runners: raceHub });
    const { runId: raceRunId } = await createRun(
      s2,
      [
        {
          id: "r_step1",
          title: "Step 1 with delayed close",
          kind: "browser_task",
          config: {
            profileId: p2.id,
            action: "click",
            url: "https://portal.example.com/step1",
            selector: "#go",
            submits: true,
          },
        },
        {
          id: "r_step2",
          title: "Step 2 same profile",
          kind: "browser_task",
          config: {
            profileId: p2.id,
            action: "read",
            url: "https://portal.example.com/step2",
          },
        },
      ],
      {},
      { edges: [{ from: "r_step1", to: "r_step2" }] },
    );
    expect(await drive(raceDeps, cfg, raceRunId)).toBe("waiting");
    const [raceDec] = await db.select().from(decisionItems).where(eq(decisionItems.processRunId, raceRunId));
    if (!raceDec) throw new Error("expected race decision");
    delayNextClose = true;
    const raceResolve = resolveDecision(raceDeps, decisionPorts, me, raceDec.id, {
      outcome: "resolved",
      choice: "approve",
      note: "Approve race",
    });
    await closeStarted;
    expect(await drive(raceDeps, cfg, raceRunId)).toBe("waiting");
    unblockClose();
    await raceResolve;
    expect(await drive(raceDeps, cfg, raceRunId)).toBe("succeeded");

    let markExpActStarted!: () => void;
    const expActStarted = new Promise<void>((r) => {
      markExpActStarted = r;
    });
    let unblockExpAct!: () => void;
    const expActGate = new Promise<void>((r) => {
      unblockExpAct = r;
    });
    const expHub: BrowserRunnerHub = {
      isOnline: (id) => id === r2,
      has: (id, f) => id === r2 && f === SECTOR_BROWSER_FEATURE,
      async call(_id, op) {
        if (op === "browser.inspect") {
          return { allowed: true, url: "https://portal.example.com/exp", fingerprint: "fp_exp" } as never;
        }
        if (op === "browser.act") {
          markExpActStarted();
          await expActGate;
          return { ok: true, url: "https://portal.example.com/exp", title: "Late" } as never;
        }
        return { closed: true } as never;
      },
    };
    let expDeps!: AppDeps;
    const expPort = createSectorBrowserPort({
      db,
      runners: expHub,
      now,
      onInterventionResumed: createProcessBrowserResumeHandler(() => expDeps, { getConfig: () => cfg }),
    });
    expDeps = makeDeps(now, { sectorBrowser: expPort, runners: expHub });
    const { runId: expRunId } = await createRun(
      s2,
      [
        {
          id: "exp_step",
          title: "Claim expires mid act",
          kind: "browser_task",
          config: {
            profileId: p2.id,
            action: "click",
            url: "https://portal.example.com/exp",
            selector: "#go",
            submits: true,
          },
        },
      ],
      {},
    );
    expect(await drive(expDeps, cfg, expRunId)).toBe("waiting");
    const [expDec] = await db.select().from(decisionItems).where(eq(decisionItems.processRunId, expRunId));
    if (!expDec) throw new Error("expected exp decision");
    const expResolve = resolveDecision(expDeps, decisionPorts, me, expDec.id, {
      outcome: "resolved",
      choice: "approve",
      note: "Approve exp",
    });
    await expActStarted;
    clockMs += 20 * 60_000;
    expect(await drive(expDeps, cfg, expRunId)).toBe("failed");
    unblockExpAct();
    await expResolve;
    const [expKey] = await db
      .select()
      .from(schema.effectKeys)
      .where(eq(schema.effectKeys.key, `process:${expRunId}:exp_step`));
    expect(expKey?.status).toBe("failed");
  });

  test("R5 regressions: fingerprinted K2->K3 escalation blocked, cancel during stopReason blocks dispatch, expired claim fails without recovery worker, and finalization cap releases incremented generation", async () => {
    const { sectorId, runnerId, profile } = await seedBrowserSector();
    let clockMs = Date.parse("2026-12-31T20:00:00.000Z");
    const now = () => new Date(clockMs);
    const cfg: MotorConfig = { budget, executors: {}, stepsPerSector: 4 };

    await seedOfficialPolicy(sectorId, {
      version: 1,
      appliesTo: { tools: ["browser.click"] },
      rules: [
        { id: "cap_k2", kind: "max_effect", max: "K2", message: "No K3 clicks" },
        {
          id: "need_ticket",
          kind: "compare",
          left: { fact: "ticket_ok" },
          op: "==",
          right: { value: 1 },
          message: "Need ticket",
        },
      ],
    });
    let fpEscActCalls = 0;
    const fpEscHub: BrowserRunnerHub = {
      isOnline: (id) => id === runnerId,
      has: (id, f) => id === runnerId && f === SECTOR_BROWSER_FEATURE,
      async call(_id, op) {
        if (op === "browser.inspect") {
          return {
            allowed: true,
            url: "https://portal.example.com/form",
            fingerprint: "fp_already_open",
            element: {
              tag: "button",
              type: "submit",
              label: "Send",
              submits: true,
              form: { method: "post" },
            },
          } as never;
        }
        if (op === "browser.act") {
          fpEscActCalls++;
          return { ok: true, url: "https://portal.example.com/form", title: "Sent" } as never;
        }
        return { closed: true } as never;
      },
    };
    let fpEscDeps!: AppDeps;
    const fpEscPort = createSectorBrowserPort({
      db,
      runners: fpEscHub,
      now,
      onInterventionResumed: createProcessBrowserResumeHandler(() => fpEscDeps, { getConfig: () => cfg }),
    });
    fpEscDeps = makeDeps(now, { sectorBrowser: fpEscPort, runners: fpEscHub });
    const { runId: fpEscRunId } = await createRun(
      sectorId,
      [
        {
          id: "fp_k2",
          title: "Fingerprinted K2 click",
          kind: "browser_task",
          config: {
            profileId: profile.id,
            action: "click",
            url: "https://portal.example.com/form",
            selector: "button",
          },
        },
      ],
      {},
    );
    expect(await drive(fpEscDeps, cfg, fpEscRunId)).toBe("waiting");
    const [fpDec] = await db.select().from(decisionItems).where(eq(decisionItems.processRunId, fpEscRunId));
    if (!fpDec) throw new Error("expected fp decision");
    expect(fpDec.effect).toBe("K2");
    await resolveDecision(fpEscDeps, decisionPorts, me, fpDec.id, {
      outcome: "resolved",
      choice: "approve",
      note: "Approve K2",
    });
    expect(await drive(fpEscDeps, cfg, fpEscRunId)).toBe("failed");
    expect(fpEscActCalls).toBe(0);
    const [fpRun] = await db.select().from(processRuns).where(eq(processRuns.id, fpEscRunId));
    expect(fpRun?.errorCode).toBe("process.policy_blocked");

    const { sectorId: s2, runnerId: r2, profile: p2 } = await seedBrowserSector();
    let cancelBudgetActCalls = 0;
    let budgetCheckCount = 0;
    let canceledInsideOnBeforeAct = false;
    let cancelRunRefId = "";
    const cancelDuringBudgetCfg: MotorConfig = {
      budget: {
        ...budget,
        async check(input) {
          budgetCheckCount++;
          if (budgetCheckCount === 4 && cancelRunRefId) {
            canceledInsideOnBeforeAct = true;
            const [r] = await db.select().from(processRuns).where(eq(processRuns.id, cancelRunRefId));
            if (r) {
              await finishRun(cancelBudgetDeps, r, "canceled", {
                errorCode: "process.canceled",
                error: "Canceled during onBeforeAct stopReason",
              });
            }
          }
          return budget.check(input);
        },
      },
      executors: {},
      stepsPerSector: 4,
    };
    const cancelBudgetHub: BrowserRunnerHub = {
      isOnline: (id) => id === r2,
      has: (id, f) => id === r2 && f === SECTOR_BROWSER_FEATURE,
      async call(_id, op, _args, opts) {
        if (op === "browser.inspect") {
          return { allowed: true, url: "https://portal.example.com/b", fingerprint: "fp_b" } as never;
        }
        if (op === "browser.act") {
          await opts?.beforeSend?.();
          cancelBudgetActCalls++;
          return { ok: true, url: "https://portal.example.com/b", title: "B" } as never;
        }
        return { closed: true } as never;
      },
    };
    let cancelBudgetDeps!: AppDeps;
    const cancelBudgetPort = createSectorBrowserPort({
      db,
      runners: cancelBudgetHub,
      now,
      onInterventionResumed: createProcessBrowserResumeHandler(() => cancelBudgetDeps, {
        getConfig: () => cancelDuringBudgetCfg,
      }),
    });
    cancelBudgetDeps = makeDeps(now, { sectorBrowser: cancelBudgetPort, runners: cancelBudgetHub });
    const { runId: cbRunId } = await createRun(
      s2,
      [
        {
          id: "cb_step",
          title: "Cancel during onBeforeAct stopReason",
          kind: "browser_task",
          config: {
            profileId: p2.id,
            action: "click",
            url: "https://portal.example.com/b",
            selector: "#go",
            submits: true,
          },
        },
      ],
      {},
    );
    cancelRunRefId = cbRunId;
    expect(await drive(cancelBudgetDeps, cancelDuringBudgetCfg, cbRunId)).toBe("waiting");
    const [cbDec] = await db.select().from(decisionItems).where(eq(decisionItems.processRunId, cbRunId));
    if (!cbDec) throw new Error("expected cb decision");
    await resolveDecision(cancelBudgetDeps, decisionPorts, me, cbDec.id, {
      outcome: "resolved",
      choice: "approve",
      note: "Approve cb",
    });
    expect(canceledInsideOnBeforeAct).toBe(true);
    expect(cancelBudgetActCalls).toBe(0);

    let slotCancelActCalls = 0;
    let slotBeforeSendCalled = false;
    let slotRunRefId = "";
    const slotHub: BrowserRunnerHub = {
      isOnline: (id) => id === r2,
      has: (id, f) => id === r2 && f === SECTOR_BROWSER_FEATURE,
      async call(_id, op, _args, opts) {
        if (op === "browser.inspect") {
          return { allowed: true, url: "https://portal.example.com/slot", fingerprint: "fp_slot" } as never;
        }
        if (op === "browser.act") {
          const [r] = await db.select().from(processRuns).where(eq(processRuns.id, slotRunRefId));
          if (r) {
            await finishRun(slotDeps, r, "canceled", {
              errorCode: "process.canceled",
              error: "Canceled while waiting for runner slot",
            });
          }
          slotBeforeSendCalled = true;
          await opts?.beforeSend?.();
          slotCancelActCalls++;
          return { ok: true, url: "https://portal.example.com/slot", title: "Slot" } as never;
        }
        return { closed: true } as never;
      },
    };
    let slotDeps!: AppDeps;
    const slotPort = createSectorBrowserPort({
      db,
      runners: slotHub,
      now,
      onInterventionResumed: createProcessBrowserResumeHandler(() => slotDeps, { getConfig: () => cfg }),
    });
    slotDeps = makeDeps(now, { sectorBrowser: slotPort, runners: slotHub });
    const { runId: slotRunId } = await createRun(
      s2,
      [
        {
          id: "slot_step",
          title: "Cancel while awaiting runner slot",
          kind: "browser_task",
          config: {
            profileId: p2.id,
            action: "click",
            url: "https://portal.example.com/slot",
            selector: "#go",
            submits: true,
          },
        },
      ],
      {},
    );
    slotRunRefId = slotRunId;
    expect(await drive(slotDeps, cfg, slotRunId)).toBe("waiting");
    const [slotDec] = await db.select().from(decisionItems).where(eq(decisionItems.processRunId, slotRunId));
    if (!slotDec) throw new Error("expected slot decision");
    await resolveDecision(slotDeps, decisionPorts, me, slotDec.id, {
      outcome: "resolved",
      choice: "approve",
      note: "Approve slot",
    });
    expect(slotBeforeSendCalled).toBe(true);
    expect(slotCancelActCalls).toBe(0);

    const selfExpHub: BrowserRunnerHub = {
      isOnline: (id) => id === r2,
      has: (id, f) => id === r2 && f === SECTOR_BROWSER_FEATURE,
      async call(_id, op) {
        if (op === "browser.inspect") {
          return { allowed: true, url: "https://portal.example.com/se", fingerprint: "fp_se" } as never;
        }
        if (op === "browser.act") {
          clockMs += 20 * 60_000;
          return { ok: true, url: "https://portal.example.com/se", title: "Too Late" } as never;
        }
        return { closed: true } as never;
      },
    };
    let selfExpDeps!: AppDeps;
    const selfExpPort = createSectorBrowserPort({
      db,
      runners: selfExpHub,
      now,
      onInterventionResumed: createProcessBrowserResumeHandler(() => selfExpDeps, { getConfig: () => cfg }),
    });
    selfExpDeps = makeDeps(now, { sectorBrowser: selfExpPort, runners: selfExpHub });
    const { runId: selfExpRunId } = await createRun(
      s2,
      [
        {
          id: "se_step",
          title: "Expires before completion without recovery worker",
          kind: "browser_task",
          config: {
            profileId: p2.id,
            action: "click",
            url: "https://portal.example.com/se",
            selector: "#go",
            submits: true,
          },
        },
      ],
      {},
    );
    expect(await drive(selfExpDeps, cfg, selfExpRunId)).toBe("waiting");
    const [seDec] = await db.select().from(decisionItems).where(eq(decisionItems.processRunId, selfExpRunId));
    if (!seDec) throw new Error("expected se decision");
    await resolveDecision(selfExpDeps, decisionPorts, me, seDec.id, {
      outcome: "resolved",
      choice: "approve",
      note: "Approve se",
    });
    expect(await drive(selfExpDeps, cfg, selfExpRunId)).toBe("failed");
    const [seKey] = await db
      .select()
      .from(schema.effectKeys)
      .where(eq(schema.effectKeys.key, `process:${selfExpRunId}:se_step`));
    expect(seKey?.status).toBe("failed");

    let markGenClose!: () => void;
    const genCloseStarted = new Promise<void>((r) => {
      markGenClose = r;
    });
    let unblockGenClose!: () => void;
    const genCloseGate = new Promise<void>((r) => {
      unblockGenClose = r;
    });
    let delayGenClose = false;
    const genHub: BrowserRunnerHub = {
      isOnline: (id) => id === r2,
      has: (id, f) => id === r2 && f === SECTOR_BROWSER_FEATURE,
      async call(_id, op) {
        if (op === "browser.inspect") {
          return { allowed: true, url: "https://portal.example.com/g1", fingerprint: "fp_g" } as never;
        }
        if (op === "browser.close") {
          if (delayGenClose) {
            delayGenClose = false;
            markGenClose();
            await genCloseGate;
          }
          return { closed: true } as never;
        }
        return { ok: true, url: "https://portal.example.com/g2", title: "G" } as never;
      },
    };
    let genDeps!: AppDeps;
    const genPort = createSectorBrowserPort({
      db,
      runners: genHub,
      now,
      onInterventionResumed: createProcessBrowserResumeHandler(() => genDeps, { getConfig: () => cfg }),
    });
    genDeps = makeDeps(now, { sectorBrowser: genPort, runners: genHub });
    const { runId: genRunId } = await createRun(
      s2,
      [
        {
          id: "g1",
          title: "Step 1 short timeout",
          kind: "browser_task",
          caps: { timeoutMs: 5_000 },
          config: {
            profileId: p2.id,
            action: "click",
            url: "https://portal.example.com/g1",
            selector: "#go",
            submits: true,
          },
        },
        {
          id: "g2",
          title: "Step 2 same profile",
          kind: "browser_task",
          config: {
            profileId: p2.id,
            action: "read",
            url: "https://portal.example.com/g2",
          },
        },
      ],
      {},
      { edges: [{ from: "g1", to: "g2" }] },
    );
    expect(await drive(genDeps, cfg, genRunId)).toBe("waiting");
    const [genDec] = await db.select().from(decisionItems).where(eq(decisionItems.processRunId, genRunId));
    if (!genDec) throw new Error("expected gen decision");
    delayGenClose = true;
    const genResolve = resolveDecision(genDeps, decisionPorts, me, genDec.id, {
      outcome: "resolved",
      choice: "approve",
      note: "Approve gen",
    });
    await genCloseStarted;
    clockMs += 21_000;
    expect(await drive(genDeps, cfg, genRunId)).toBe("succeeded");
    unblockGenClose();
    await genResolve;
  });
});
