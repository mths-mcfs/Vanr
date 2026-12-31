import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { SectorBudgetPort, SectorBudgetStatus } from "@vanr/contract";
import type { ProcessSpec } from "@vanr/core/process-spec";
import { type OpenDb, openDb, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { eq } from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "../context";
import { createWorkspace } from "../members";
import { stepExecute } from "./motor-exec";
import { stepNext } from "./motor-next";
import {
  EffectNotSent,
  errorText,
  isRetryableNotSent,
  type MotorConfig,
  notSent,
  notSentCode,
} from "./motor-ports";
import { processAccess, publishProcess } from "./service";

const { processes, processRuns, processRunSteps, effectKeys } = schema;

describe("EffectNotSent and notSent helpers", () => {
  test("constructor preserves backwards compatibility and enforces non-retryable input_required invariant", () => {
    const def = new EffectNotSent("connection refused");
    expect(def.dispatched).toBe(false);
    expect(def.retryable).toBe(true);
    expect(def.code).toBeUndefined();

    const legacyFalse = new EffectNotSent("manifest drift", false);
    expect(legacyFalse.retryable).toBe(false);
    expect(legacyFalse.code).toBeUndefined();

    const optFalse = new EffectNotSent("bad grant", { retryable: false });
    expect(optFalse.retryable).toBe(false);

    const inputReq = new EffectNotSent("needs approval", { code: "input_required" });
    expect(inputReq.code).toBe("input_required");
    expect(inputReq.retryable).toBe(false);

    const inputReqForced = new EffectNotSent("needs approval", {
      code: "input_required",
      retryable: true,
    });
    expect(inputReqForced.code).toBe("input_required");
    expect(inputReqForced.retryable).toBe(false);

    const legacyInputReq = new EffectNotSent("CRM asked for input a process can't give");
    expect(legacyInputReq.code).toBe("input_required");
    expect(legacyInputReq.retryable).toBe(false);

    const legacyInputReqTrue = new EffectNotSent("CRM asked for input a process can't give", true);
    expect(legacyInputReqTrue.code).toBe("input_required");
    expect(legacyInputReqTrue.retryable).toBe(false);
  });

  const helperCases: {
    name: string;
    err: unknown;
    expectedNotSent: boolean;
    expectedRetryable: boolean;
    expectedCode: string | null;
  }[] = [
    {
      name: "default EffectNotSent is retryable",
      err: new EffectNotSent("temporary failure"),
      expectedNotSent: true,
      expectedRetryable: true,
      expectedCode: null,
    },
    {
      name: "EffectNotSent(msg, false) is non-retryable",
      err: new EffectNotSent("pinned hash mismatch", false),
      expectedNotSent: true,
      expectedRetryable: false,
      expectedCode: null,
    },
    {
      name: "EffectNotSent with { retryable: false } is non-retryable",
      err: new EffectNotSent("revoked grant", { retryable: false }),
      expectedNotSent: true,
      expectedRetryable: false,
      expectedCode: null,
    },
    {
      name: "EffectNotSent with { code: input_required } is non-retryable",
      err: new EffectNotSent("needs form", { code: "input_required" }),
      expectedNotSent: true,
      expectedRetryable: false,
      expectedCode: "input_required",
    },
    {
      name: "EffectNotSent with { code: input_required, retryable: true } is non-retryable",
      err: new EffectNotSent("needs form", { code: "input_required", retryable: true }),
      expectedNotSent: true,
      expectedRetryable: false,
      expectedCode: "input_required",
    },
    {
      name: "legacy EffectNotSent input_required message is non-retryable",
      err: new EffectNotSent("MCP asked for input a process can't give"),
      expectedNotSent: true,
      expectedRetryable: false,
      expectedCode: "input_required",
    },
    {
      name: "duck-typed { dispatched: false, retryable: false } is non-retryable",
      err: { dispatched: false, retryable: false, message: "not allowed" },
      expectedNotSent: true,
      expectedRetryable: false,
      expectedCode: null,
    },
    {
      name: "duck-typed { dispatched: false, code: input_required, retryable: true } is non-retryable",
      err: { dispatched: false, code: "input_required", retryable: true, message: "needs user" },
      expectedNotSent: true,
      expectedRetryable: false,
      expectedCode: "input_required",
    },
    {
      name: "duck-typed legacy input_required message is non-retryable",
      err: { dispatched: false, message: "MCP asked for input a process can't give" },
      expectedNotSent: true,
      expectedRetryable: false,
      expectedCode: "input_required",
    },
    {
      name: "duck-typed { dispatched: false } without retryable stays retryable",
      err: { dispatched: false, message: "transient error" },
      expectedNotSent: true,
      expectedRetryable: true,
      expectedCode: null,
    },
    {
      name: "regular Error is not notSent and fails closed in isRetryableNotSent",
      err: new Error("boom"),
      expectedNotSent: false,
      expectedRetryable: false,
      expectedCode: null,
    },
    {
      name: "null is not notSent",
      err: null,
      expectedNotSent: false,
      expectedRetryable: false,
      expectedCode: null,
    },
  ];

  test.each(helperCases)("$name", ({ err, expectedNotSent, expectedRetryable, expectedCode }) => {
    expect(notSent(err)).toBe(expectedNotSent);
    expect(isRetryableNotSent(err)).toBe(expectedRetryable);
    expect(notSentCode(err)).toBe(expectedCode);
  });

  test("errorText extracts and redacts duck-typed object messages including AIza and github_pat", () => {
    expect(
      errorText({
        dispatched: false,
        retryable: false,
        message:
          "Failed with Bearer secret_token_12345 AIzaSyD1234567890abcdefghijklmno12345 github_pat_11ABCDEF1234567890_tok",
      }),
    ).toBe("Failed with Bearer [redacted] [redacted] [redacted]");
  });
});

describe("connectorEffect retry behavior through stepNext and stepExecute", () => {
  let opened: OpenDb | undefined;
  let deps: AppDeps;
  let ws = "";
  const sector = "sec_conn";
  const ana = { id: "u_ana", name: "Ana" };
  let me: WorkspaceMember;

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
    ws = (await createWorkspace(db, { name: "ConnShop", context: "", user: ana })).workspaceId;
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

  async function createRun(maxAttempts: number) {
    const processId = newId("prc");
    const spec: ProcessSpec = {
      version: 1,
      name: "Notify",
      triggers: [{ kind: "manual" }],
      caps: { maxAttempts },
      entry: "notify",
      steps: [
        {
          id: "notify",
          title: "Notify team",
          kind: "connector_action",
          config: { service: "slack", action: "post", effect: "K2" },
          caps: { maxAttempts },
        },
      ],
      edges: [],
    };
    await deps.db.insert(processes).values({
      id: processId,
      workspaceId: ws,
      sectorId: sector,
      name: spec.name,
      draftSpec: spec,
    });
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
      input: {},
      startedBy: { type: "person", id: ana.id },
    });
    return runId;
  }

  async function drive(cfg: MotorConfig, runId: string) {
    for (let i = 0; i < 20; i++) {
      const action = await stepNext(deps, cfg, runId);
      if (action.type === "end") return action.status;
      if (action.type === "exec") {
        await stepExecute(deps, cfg, runId, action.stepId, action.attempt);
        continue;
      }
      throw new Error(`unexpected motor action: ${action.type}`);
    }
    throw new Error("motor loop exceeded guard");
  }

  test("default EffectNotSent retries up to maxAttempts and clears pending effectKeys between attempts", async () => {
    const runId = await createRun(4);
    let attempts = 0;
    const keys: string[] = [];
    const cfg: MotorConfig = {
      budget,
      stepsPerSector: 1,
      executors: {
        connector: {
          async execute(ctx) {
            attempts++;
            keys.push(ctx.idempotencyKey);
            throw new EffectNotSent("connection reset");
          },
        },
      },
    };

    const finalStatus = await drive(cfg, runId);
    expect(finalStatus).toBe("failed");
    expect(attempts).toBe(4);
    expect(keys).toEqual(Array(4).fill(`process:${runId}:notify`));

    const steps = await deps.db.select().from(processRunSteps).where(eq(processRunSteps.runId, runId));
    expect(steps).toHaveLength(4);
    expect(steps.every((s) => s.status === "failed" && s.output?.retryable === true)).toBe(true);

    const remainingKeys = await deps.db.select().from(effectKeys).where(eq(effectKeys.runId, runId));
    expect(remainingKeys).toHaveLength(0);
  });

  const nonRetryableCases: { name: string; buildError: () => unknown; expectedMessage: string }[] = [
    {
      name: "new EffectNotSent(msg, false)",
      buildError: () => new EffectNotSent("manifest drift", false),
      expectedMessage: "manifest drift",
    },
    {
      name: "new EffectNotSent(msg, { retryable: false })",
      buildError: () => new EffectNotSent("grant revoked", { retryable: false }),
      expectedMessage: "grant revoked",
    },
    {
      name: "new EffectNotSent(msg, { code: 'input_required' })",
      buildError: () => new EffectNotSent("connector needs user form", { code: "input_required" }),
      expectedMessage: "connector needs user form",
    },
    {
      name: "new EffectNotSent(msg, { code: 'input_required', retryable: true })",
      buildError: () =>
        new EffectNotSent("connector needs user form", { code: "input_required", retryable: true }),
      expectedMessage: "connector needs user form",
    },
    {
      name: "duck-typed { dispatched: false, retryable: false }",
      buildError: () => ({ dispatched: false, retryable: false, message: "duck non-retryable" }),
      expectedMessage: "duck non-retryable",
    },
    {
      name: "legacy EffectNotSent input_required message",
      buildError: () => new EffectNotSent("MCP asked for input a process can't give"),
      expectedMessage: "MCP asked for input a process can't give",
    },
    {
      name: "duck-typed legacy input_required message",
      buildError: () => ({ dispatched: false, message: "MCP asked for input a process can't give" }),
      expectedMessage: "MCP asked for input a process can't give",
    },
  ];

  test.each(nonRetryableCases)(
    "$name fails on attempt 1 without retry even when maxAttempts is 4 and clears effectKeys",
    async ({ buildError, expectedMessage }) => {
      const runId = await createRun(4);
      let attempts = 0;
      const cfg: MotorConfig = {
        budget,
        stepsPerSector: 1,
        executors: {
          connector: {
            async execute() {
              attempts++;
              throw buildError();
            },
          },
        },
      };

      const finalStatus = await drive(cfg, runId);
      expect(finalStatus).toBe("failed");
      expect(attempts).toBe(1);

      const [run] = await deps.db.select().from(processRuns).where(eq(processRuns.id, runId));
      expect(run?.status).toBe("failed");
      expect(run?.errorCode).toBe("process.effect_failed");
      expect(run?.error).toContain(expectedMessage);

      const steps = await deps.db.select().from(processRunSteps).where(eq(processRunSteps.runId, runId));
      expect(steps).toHaveLength(1);
      expect(steps[0]?.attempt).toBe(1);
      expect(steps[0]?.status).toBe("failed");
      expect(steps[0]?.output?.retryable).toBe(false);

      const remainingKeys = await deps.db.select().from(effectKeys).where(eq(effectKeys.runId, runId));
      expect(remainingKeys).toHaveLength(0);
    },
  );
});
