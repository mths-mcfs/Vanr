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
import { createSectorBrowserPort } from "./browser-runner-port";
import type { BrowserTaskInput, BrowserTaskOutcome, SectorBrowserPort } from "./browser-step";
import { draftProcess, summarize } from "./builder";
import { stepExecute } from "./motor-exec";
import { stepNext } from "./motor-next";
import type { MotorConfig, ProcessExecutors } from "./motor-ports";
import { processAccess, publishProcess } from "./service";
import { simulateProcess } from "./simulate";

const {
  browserInterventions,
  browserSessions,
  decisionItems,
  domainEvents,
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

async function seedBrowserSector(opts?: {
  sites?: { pattern: string; access: "read" | "write" }[];
  features?: string[];
}) {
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
  return { processId, runId };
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

function makeDeps(now: () => Date, sectorBrowser?: AppDeps["sectorBrowser"]): AppDeps {
  return {
    db,
    now,
    ...(sectorBrowser ? { sectorBrowser } : {}),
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
      _risk: { readExternal: true, sources: ["https://portal.example.com/orders/42"] },
    });

    const [completedEvent] = await db
      .select()
      .from(domainEvents)
      .where(and(eq(domainEvents.subjectId, runId), eq(domainEvents.type, "process.run_completed")));
    expect(completedEvent?.untrusted).toBe(true);
  });

  test("pauses on intervention_required without duplicating decision_items and resumes cleanly after approval", async () => {
    const { sectorId, runnerId, profile } = await seedBrowserSector();
    let clockMs = Date.parse("2026-12-31T15:00:00.000Z");
    const now = () => new Date(clockMs);
    const inspectFingerprint = "fp_submit_1";
    const runnerHub: BrowserRunnerHub = {
      isOnline: (id) => id === runnerId,
      has: (id, feature) =>
        id === runnerId && (feature === SECTOR_BROWSER_FEATURE || feature === BROWSER_HEADED_FEATURE),
      async call(_id, op) {
        if (op === "browser.open") {
          return { ok: true, url: "https://portal.example.com/submit", title: "Submit" } as never;
        }
        if (op === "browser.inspect") {
          return {
            allowed: true,
            url: "https://portal.example.com/submit",
            fingerprint: inspectFingerprint,
            element: {
              tag: "button",
              type: "submit",
              label: "Confirm transfer",
              role: "button",
              form: { action: "https://portal.example.com/submit", method: "post", search: false },
            },
          } as never;
        }
        if (op === "browser.close") return { closed: true } as never;
        return { ok: true, url: "https://portal.example.com/submit", title: "Submit" } as never;
      },
    };
    const sectorBrowser = createSectorBrowserPort({ db, runners: runnerHub, now });
    const deps = makeDeps(now, sectorBrowser);
    const downstreamUntrusted: boolean[] = [];
    const cfg: MotorConfig = {
      budget,
      executors: {
        agentTask: {
          async run(ctx) {
            downstreamUntrusted.push(ctx.untrusted);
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

    const pausedStatus = await drive(deps, cfg, runId);
    expect(pausedStatus).toBe("waiting");

    const decisions = await db
      .select()
      .from(decisionItems)
      .where(and(eq(decisionItems.workspaceId, ws), eq(decisionItems.processRunId, runId)));
    expect(decisions).toHaveLength(1);
    const decision = decisions[0];
    if (!decision) throw new Error("expected decision item");
    expect(decision.subjectKind).toBe("browser_intervention");

    const [waitingStep] = await db
      .select()
      .from(processRunSteps)
      .where(and(eq(processRunSteps.runId, runId), eq(processRunSteps.stepId, "submit_portal")));
    expect(waitingStep?.status).toBe("waiting");
    expect(waitingStep?.decisionItemId).toBe(decision.id);

    await resolveDecision(deps, decisionPorts, me, decision.id, {
      outcome: "resolved",
      choice: "approve",
      note: "Confirmed live",
    });

    const [biAfter] = await db
      .select()
      .from(browserInterventions)
      .where(eq(browserInterventions.id, decision.subjectId ?? ""));
    expect(biAfter?.status).toBe("done");

    const finalStatus = await drive(deps, cfg, runId);
    expect(finalStatus).toBe("succeeded");
    expect(downstreamUntrusted).toEqual([true]);

    const [doneStep] = await db
      .select()
      .from(processRunSteps)
      .where(and(eq(processRunSteps.runId, runId), eq(processRunSteps.stepId, "submit_portal")));
    expect(doneStep?.status).toBe("succeeded");
    expect(doneStep?.output).toMatchObject({
      outcome: "approved",
      resumed: true,
      note: "Confirmed live",
      _risk: { readExternal: true },
    });

    const leases = await db.select().from(browserSessions).where(eq(browserSessions.holderRunId, runId));
    expect(leases.every((l) => l.state === "released")).toBe(true);
    clockMs += 1_000;
  });

  test("fails closed when intervention is rejected, expired, or page changed", async () => {
    const { sectorId, runnerId, profile } = await seedBrowserSector();
    let clockMs = Date.parse("2026-12-31T16:00:00.000Z");
    const now = () => new Date(clockMs);
    let fingerprint = "fp_orig";
    const runnerHub: BrowserRunnerHub = {
      isOnline: (id) => id === runnerId,
      has: (id, feature) => id === runnerId && feature === SECTOR_BROWSER_FEATURE,
      async call(_id, op) {
        if (op === "browser.inspect") {
          return {
            allowed: true,
            url: "https://portal.example.com/upload",
            fingerprint,
          } as never;
        }
        if (op === "browser.close") return { closed: true } as never;
        return { ok: true, url: "https://portal.example.com/upload", title: "Upload" } as never;
      },
    };
    const sectorBrowser = createSectorBrowserPort({ db, runners: runnerHub, now });
    const deps = makeDeps(now, sectorBrowser);
    const cfg: MotorConfig = { budget, executors: {}, stepsPerSector: 4 };

    const { runId: rejectRunId } = await createRun(
      sectorId,
      [
        {
          id: "up",
          title: "Upload doc",
          kind: "browser_task",
          config: { profileId: profile.id, action: "upload", url: "https://portal.example.com/upload" },
        },
      ],
      {},
    );
    expect(await drive(deps, cfg, rejectRunId)).toBe("waiting");
    const [rejectDec] = await db
      .select()
      .from(decisionItems)
      .where(eq(decisionItems.processRunId, rejectRunId));
    if (!rejectDec) throw new Error("missing decision");
    await resolveDecision(deps, decisionPorts, me, rejectDec.id, {
      outcome: "resolved",
      choice: "reject",
      note: "Not now",
    });
    expect(await drive(deps, cfg, rejectRunId)).toBe("failed");
    const [rejectedRun] = await db.select().from(processRuns).where(eq(processRuns.id, rejectRunId));
    expect(rejectedRun?.errorCode).toBe("process.browser_intervention_rejected");

    const { runId: expiredRunId } = await createRun(
      sectorId,
      [
        {
          id: "up",
          title: "Upload doc",
          kind: "browser_task",
          config: { profileId: profile.id, action: "upload", url: "https://portal.example.com/upload" },
        },
      ],
      {},
    );
    expect(await drive(deps, cfg, expiredRunId)).toBe("waiting");
    clockMs += 20 * 60_000;
    expect(await drive(deps, cfg, expiredRunId)).toBe("failed");
    const [expiredRun] = await db.select().from(processRuns).where(eq(processRuns.id, expiredRunId));
    expect(expiredRun?.errorCode).toBe("process.browser_intervention_expired");

    const { runId: changedRunId } = await createRun(
      sectorId,
      [
        {
          id: "up",
          title: "Upload doc",
          kind: "browser_task",
          config: { profileId: profile.id, action: "upload", url: "https://portal.example.com/upload" },
        },
      ],
      {},
    );
    expect(await drive(deps, cfg, changedRunId)).toBe("waiting");
    const [changedDec] = await db
      .select()
      .from(decisionItems)
      .where(eq(decisionItems.processRunId, changedRunId));
    if (!changedDec) throw new Error("missing decision");
    fingerprint = "fp_tampered";
    await resolveDecision(deps, decisionPorts, me, changedDec.id, {
      outcome: "resolved",
      choice: "approve",
      note: "Approved blindly",
    });
    expect(await drive(deps, cfg, changedRunId)).toBe("failed");
    const [changedRun] = await db.select().from(processRuns).where(eq(processRuns.id, changedRunId));
    expect(changedRun?.errorCode).toBe("process.browser_page_changed");
  });

  test("marks terminal policy/feature refusals non-retryable and retries transient slot refusals", async () => {
    const { sectorId, profile } = await seedBrowserSector({
      sites: [{ pattern: "allowed.example.com", access: "read" }],
      features: [SECTOR_BROWSER_FEATURE],
    });
    const now = () => new Date();
    const runnerHub: BrowserRunnerHub = {
      isOnline: () => true,
      has: (_id, feature) => feature === SECTOR_BROWSER_FEATURE,
      call: async () => ({ ok: true }) as never,
    };
    const sectorBrowser = createSectorBrowserPort({ db, runners: runnerHub, now });
    const deps = makeDeps(now, sectorBrowser);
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

    const { runId: headedRunId } = await createRun(
      sectorId,
      [
        {
          id: "headed",
          title: "Headed missing",
          kind: "browser_task",
          caps: { maxAttempts: 3 },
          config: {
            profileId: profile.id,
            action: "read",
            url: "https://allowed.example.com/home",
            headed: true,
          },
        },
      ],
      {},
    );
    expect(await drive(deps, cfg, headedRunId)).toBe("failed");
    const headedAttempts = await db
      .select()
      .from(processRunSteps)
      .where(and(eq(processRunSteps.runId, headedRunId), eq(processRunSteps.stepId, "headed")));
    expect(headedAttempts).toHaveLength(1);
    expect(headedAttempts[0]?.output).toMatchObject({
      errorCode: "process.browser_missing_headed_feature",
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

describe("browser_task simulate and builder", () => {
  test("simulateProcess resolves bindings, estimates effect, sets readExternal, and raises Flag A", () => {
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
            profileId: "bprof_1",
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
      ],
      edges: [
        { from: "read_base", to: "open_portal" },
        { from: "open_portal", to: "notify" },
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
      profileId: "bprof_1",
      action: "read",
      url: "https://portal.example.com/status",
      headed: true,
    });
    expect(sim.wouldDo).toEqual([
      { tool: "browser.read", title: "Open portal", effect: "K0", decision: "allow" },
      { tool: "slack.post", title: "Notify Slack", effect: "K2", decision: "ask" },
    ]);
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
    expect(bad.steps[0]?.error).toContain("http and https");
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
});
