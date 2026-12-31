import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { SectorBudgetPort, SectorBudgetStatus } from "@vanr/contract";
import { type GateCall, payloadHash } from "@vanr/core/effects";
import type { JsonValue, ProcessSpec, ProcessStep } from "@vanr/core/process-spec";
import { type OpenDb, openDb, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "../context";
import { createWorkspace } from "../members";
import { stepExecute } from "./motor-exec";
import { stepNext } from "./motor-next";
import type { EffectPolicyPort, MotorConfig, ProcessExecutors } from "./motor-ports";
import { processAccess, publishProcess } from "./service";

const { processes, processRuns, processRunSteps, decisionItems, effectKeys } = schema;

let opened: OpenDb | undefined;
let deps: AppDeps;
let ws = "";
let me: WorkspaceMember;
const sector = "sec_bind";
const ana = { id: "u_ana", name: "Ana" };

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

beforeAll(async () => {
  opened = await openDb({ kind: "pglite", dataDir: null });
  const { db } = opened;
  await db.insert(schema.users).values({ ...ana, email: "ana@example.com" });
  ws = (await createWorkspace(db, { name: "BindShop", context: "", user: ana })).workspaceId;
  await db.insert(schema.sectors).values({ id: sector, workspaceId: ws, name: "Ops", slug: "ops" });
  me = { workspaceId: ws, userId: ana.id, role: "owner", handle: "ana" };
  await db.insert(schema.connections).values({
    id: "conn_slack",
    workspaceId: ws,
    connector: "slack",
    label: "slack",
    authKind: "none",
  });
  await db.insert(schema.sectorGrants).values({
    id: newId("sgr"),
    workspaceId: ws,
    sectorId: sector,
    resourceKind: "connection",
    resourceId: "conn_slack",
  });
  deps = { db, now: () => new Date() } as unknown as AppDeps;
});

afterAll(() => opened?.close());

async function createRun(steps: ProcessStep[], input: Record<string, unknown>, version: 1 | 2 = 2) {
  const processId = newId("prc");
  const spec: ProcessSpec = {
    version,
    name: "Bound",
    triggers: [{ kind: "manual" }],
    entry: steps[0]?.id,
    steps,
    edges: steps.slice(1).map((s, i) => ({ from: steps[i]?.id ?? "", to: s.id })),
  };
  await deps.db
    .insert(processes)
    .values({ id: processId, workspaceId: ws, sectorId: sector, name: spec.name, draftSpec: spec });
  const access = await processAccess(deps.db, me, processId);
  await publishProcess(deps.db, access, { by: ana.id, note: null, at: new Date() });
  const runId = newId("prun");
  await deps.db.insert(processRuns).values({
    id: runId,
    workspaceId: ws,
    sectorId: sector,
    processId,
    version: 1,
    status: "queued",
    trigger: "manual",
    input,
    startedBy: { type: "person", id: ana.id },
  });
  return runId;
}

async function drive(cfg: MotorConfig, runId: string) {
  for (let i = 0; i < 20; i++) {
    const action = await stepNext(deps, cfg, runId);
    if (action.type === "end") return action.status;
    if (action.type === "wait") return "waiting";
    await stepExecute(deps, cfg, runId, action.stepId, action.attempt);
  }
  throw new Error("motor loop exceeded guard");
}

const attemptsOf = (runId: string, stepId: string) =>
  deps.db
    .select()
    .from(processRunSteps)
    .where(and(eq(processRunSteps.runId, runId), eq(processRunSteps.stepId, stepId)));

async function runOf(runId: string) {
  const [run] = await deps.db.select().from(processRuns).where(eq(processRuns.id, runId));
  return run;
}

function harness() {
  const executed: Record<string, unknown>[] = [];
  const ciCalls: GateCall[] = [];
  const agentIds: (string | null)[] = [];
  const beforeGate: { input: unknown; persisted: unknown }[] = [];
  const persisted = async () => {
    const rows = await deps.db.select().from(processRunSteps).where(eq(processRunSteps.stepId, "act"));
    return rows.find((r) => r.status === "running")?.input?.resolvedInput;
  };
  const executors: ProcessExecutors = {
    connector: {
      async execute(ctx) {
        executed.push(ctx.input);
        return { output: { sent: true } };
      },
    },
    mutate: {
      async apply(_tx, ctx) {
        executed.push(ctx.input);
        return { output: { written: true } };
      },
    },
    businessCi: {
      async evaluate(ctx) {
        ciCalls.push(...(ctx.calls ?? []));
        return { outcome: "approved", findings: [] };
      },
    },
    agentTask: {
      async run(ctx) {
        agentIds.push(ctx.agentId);
        return { output: { summary: "ok" }, agentRunId: null };
      },
    },
  };
  const effects: EffectPolicyPort = {
    async approval() {
      beforeGate.push({ input: null, persisted: await persisted() });
      return null;
    },
    async destinationAllowed({ input }) {
      beforeGate.push({ input, persisted: await persisted() });
      return true;
    },
  };
  const cfg: MotorConfig = { budget, stepsPerSector: 1, executors, effects };
  return { cfg, executed, ciCalls, agentIds, beforeGate };
}

const calc: ProcessStep = {
  id: "calc",
  title: "Calc",
  kind: "deterministic_code",
  config: { source: JSON.stringify({ email: "$.input.email", amount: 80 }) },
};
const boundInput = {
  to: { fromStep: "calc", path: "email" },
  amount: { fromStep: "calc", path: "amount" },
  body: { fromInput: "message" },
  note: { fromInput: "note", default: "No note" },
};
const launchInput = { email: "ana@example.com", message: "Hello" };
const resolved = { to: "ana@example.com", amount: 80, body: "Hello", note: "No note" };

type EffectKind = "connector_action" | "mutate_workspace";
const act = (kind: EffectKind, input: Record<string, JsonValue>, attempts = 1): ProcessStep => ({
  id: "act",
  title: "Act",
  context: { steps: ["calc"] },
  caps: { maxAttempts: attempts },
  ...(kind === "connector_action"
    ? { kind, config: { service: "slack", action: "delete_message", effect: "K3", input } }
    : { kind, config: { target: "issue", operation: "delete", input } }),
});
const kinds: { kind: EffectKind; tool: string }[] = [
  { kind: "connector_action", tool: "slack.delete_message" },
  { kind: "mutate_workspace", tool: "workspace.issue.delete" },
];

async function decisionFor(runId: string) {
  const [item] = await deps.db.select().from(decisionItems).where(eq(decisionItems.processRunId, runId));
  if (!item) throw new Error("no decision");
  return item;
}

describe("value bindings in the live motor", () => {
  test.each(kinds)("$kind resolves and persists its input before the gate asks", async ({ kind, tool }) => {
    const h = harness();
    const runId = await createRun([calc, act(kind, boundInput)], launchInput);
    expect(await drive(h.cfg, runId)).toBe("waiting");

    expect(h.beforeGate.length).toBeGreaterThan(0);
    for (const seen of h.beforeGate) expect(seen.persisted).toEqual(resolved);
    if (kind === "connector_action") expect(h.beforeGate.at(-1)?.input).toEqual(resolved);

    const [row] = await attemptsOf(runId, "act");
    expect(row?.status).toBe("waiting");
    expect(row?.input).toEqual({
      input: launchInput,
      steps: { calc: { email: "ana@example.com", amount: 80 } },
      resolvedInput: resolved,
    });
    const { payload } = await decisionFor(runId);
    expect(payload.payloadHash).toBe(payloadHash(tool, resolved));
    expect(payload.preview).toMatchObject({ recipients: ["ana@example.com"] });
    const { body } = payload.preview as { body: string };
    expect(JSON.parse(body.slice(body.indexOf("Input: ") + "Input: ".length))).toEqual(resolved);
    expect(h.executed).toEqual([]);
  });

  test.each(kinds)("$kind runs the approved input after its sources change", async ({ kind }) => {
    const h = harness();
    const runId = await createRun([calc, act(kind, boundInput)], launchInput);
    expect(await drive(h.cfg, runId)).toBe("waiting");

    await deps.db
      .update(processRuns)
      .set({ input: { email: "eve@example.com", message: "Changed", note: "Changed" } })
      .where(eq(processRuns.id, runId));
    await deps.db
      .update(processRunSteps)
      .set({ output: { email: "eve@example.com", amount: 9_999 } })
      .where(and(eq(processRunSteps.runId, runId), eq(processRunSteps.stepId, "calc")));
    const item = await decisionFor(runId);
    await deps.db
      .update(decisionItems)
      .set({ status: "resolved", resolution: { choice: "approve", note: null } })
      .where(eq(decisionItems.id, item.id));

    expect(await drive(h.cfg, runId)).toBe("succeeded");
    expect(h.executed).toEqual([resolved]);
    const rows = await attemptsOf(runId, "act");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.input?.resolvedInput).toEqual(resolved);
  });

  const brokenInputs: [string, Record<string, JsonValue>][] = [
    ["a missing input value", { body: { fromInput: "absent" } }],
    ["a missing step value", { body: { fromStep: "calc", path: "absent" } }],
    ["a root that is no object", { fromStep: "calc", path: "amount" }],
  ];
  const broken = kinds.flatMap(({ kind }) => brokenInputs.map(([name, input]) => ({ kind, name, input })));
  test.each(broken)("$kind with $name fails once without retrying", async ({ kind, input }) => {
    const h = harness();
    const runId = await createRun([calc, act(kind, input, 3)], launchInput);
    expect(await drive(h.cfg, runId)).toBe("failed");
    expect((await runOf(runId))?.errorCode).toBe("process.binding_error");
    const rows = await attemptsOf(runId, "act");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      attempt: 1,
      status: "failed",
      output: { errorCode: "process.binding_error", retryable: false },
    });
    expect(rows[0]?.input).not.toHaveProperty("resolvedInput");
    expect(h.beforeGate).toEqual([]);
    expect(h.executed).toEqual([]);
    expect(await deps.db.select().from(effectKeys).where(eq(effectKeys.runId, runId))).toEqual([]);
  });

  test("business_ci receives the gated effect's resolved input", async () => {
    const h = harness();
    const ci: ProcessStep = {
      id: "ci",
      title: "CI",
      kind: "business_ci",
      config: { action: "Delete", policyPageIds: ["pg_any"] },
    };
    const runId = await createRun([calc, ci, act("connector_action", boundInput)], launchInput);
    expect(await drive(h.cfg, runId)).toBe("waiting");
    expect(h.ciCalls.map((c) => c.input)).toEqual([resolved]);
  });

  test("business_ci suspends with gap_evidence when a gated effect has a pending root binding", async () => {
    const h = harness();
    const ci: ProcessStep = {
      id: "ci",
      title: "CI",
      kind: "business_ci",
      config: { action: "Pay", policyPageIds: ["pg_any"] },
    };
    const late: ProcessStep = {
      id: "late",
      title: "Late",
      kind: "deterministic_code",
      config: { source: JSON.stringify({ payload: { amount: 500 } }) },
    };
    const pay: ProcessStep = {
      id: "pay",
      title: "Pay",
      kind: "connector_action",
      context: { steps: ["late"] },
      config: {
        service: "slack",
        action: "post",
        effect: "K2",
        input: { fromStep: "late", path: "payload" },
      },
    };
    const runId = await createRun([ci, late, pay], { amount: 10 });
    expect(await drive(h.cfg, runId)).toBe("waiting");
    const [ciRow] = await attemptsOf(runId, "ci");
    expect(ciRow?.status).toBe("waiting");
    expect(ciRow?.output).toMatchObject({ outcome: "gap_evidence" });
    expect(h.executed).toEqual([]);
  });

  test("business_ci preserves known sibling fields and still blocks when another field is pending", async () => {
    const policyId = newId("pg");
    await deps.db.insert(schema.knowledgePages).values({
      id: policyId,
      workspaceId: ws,
      slug: `cap-${policyId}`,
      title: "Cap policy",
      docKind: "policy",
      docStatus: "official",
      officialVersion: 1,
      sectorId: sector,
      updatedBy: { type: "person", id: ana.id } as never,
      policySpec: {
        version: 1,
        rules: [
          {
            kind: "compare",
            id: "cap",
            left: { fact: "amount" },
            op: "<=",
            right: { value: 100 },
            message: "Up to 100",
          },
        ],
      } as never,
    });

    const h = harness();
    const { businessCi: _drop, ...noSemantic } = h.cfg.executors;
    const cfg: MotorConfig = { ...h.cfg, executors: noSemantic };
    const ci: ProcessStep = {
      id: "ci",
      title: "CI",
      kind: "business_ci",
      config: { action: "Pay", policyPageIds: [policyId] },
    };
    const late: ProcessStep = {
      id: "late",
      title: "Late",
      kind: "deterministic_code",
      config: { source: JSON.stringify({ text: "hello" }) },
    };
    const pay: ProcessStep = {
      id: "pay",
      title: "Pay",
      kind: "connector_action",
      context: { steps: ["late"] },
      config: {
        service: "slack",
        action: "post",
        effect: "K2",
        input: { amount: 500, body: { fromStep: "late", path: "text" } },
      },
    };
    const runId = await createRun([ci, late, pay], { amount: 10 });
    expect(await drive(cfg, runId)).toBe("failed");
    const [ciRow] = await attemptsOf(runId, "ci");
    expect(ciRow?.status).toBe("failed");
    expect(ciRow?.error).toContain("blocked");
    expect(h.executed).toEqual([]);
  });

  test.each(kinds)(
    "version 1 %s executes literal payloads containing fromInput keys unchanged",
    async ({ kind }) => {
      const h = harness();
      const legacyInput = {
        metadata: { fromInput: "region", label: "old" },
        exact: { fromInput: "region" },
      };
      const step: ProcessStep =
        kind === "connector_action"
          ? {
              id: "act",
              title: "Act",
              kind,
              config: { service: "slack", action: "post", effect: "K2", input: legacyInput },
            }
          : {
              id: "act",
              title: "Act",
              kind,
              config: { target: "issue", operation: "create", input: legacyInput },
            };
      const runId = await createRun([step], { region: "north" }, 1);
      expect(await drive(h.cfg, runId)).toBe("succeeded");
      expect(h.executed).toEqual([legacyInput]);
    },
  );

  test("agent_task runs with no agent id", async () => {
    const h = harness();
    const think: ProcessStep = {
      id: "think",
      title: "Think",
      kind: "agent_task",
      config: { instructions: "Go" },
    };
    const runId = await createRun([think], {});
    expect(await drive(h.cfg, runId)).toBe("succeeded");
    expect(h.agentIds).toEqual([null]);
  });
});
