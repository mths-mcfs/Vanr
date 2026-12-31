import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ActorRef, DecisionBrief } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { seedWorkspace } from "../../test/seed";
import type { BusEvent } from "../events/bus";
import { processFailureDecisions, serverSubscribers } from "../events/subscribers";
import type { RealtimeEvent } from "../realtime/hub";
import type { RunningServer } from "../server";
import {
  EFFECT_UNKNOWN_ERROR_CODE,
  FAILURE_INCIDENT_SUBJECT_KIND,
  failureIncidentDedupeKey,
  MAX_AFFECTED_RUN_IDS,
  normalizeIncidentSegment,
  recordProcessFailureIncident,
} from "./incidents";

const { decisionItems, processes, processRuns, processRunSteps, processVersions, sectors } = schema;

let server: RunningServer;
let ws: string;
let ownerId: string;
let sectorA: string;
let sectorB: string;

beforeAll(async () => {
  server = await startTestServer();
  const ana = await signedIn(server, "Ana", "ana@incidents.test");
  ownerId = ana.user.id;
  ({ workspaceId: ws } = await seedWorkspace(server, ana, "Ops"));
  sectorA = newId("sec");
  sectorB = newId("sec");
  await server.deps.db.insert(sectors).values([
    { id: sectorA, workspaceId: ws, name: "Billing", slug: "billing" },
    { id: sectorB, workspaceId: ws, name: "Support", slug: "support" },
  ]);
}, SERVER_TEST_MS);

afterAll(async () => {
  await server?.stop();
});

function makeEvent(overrides: Partial<BusEvent> & { payload?: Record<string, unknown> } = {}): BusEvent {
  return {
    id: newId("evt"),
    workspaceId: ws,
    sectorId: sectorA,
    type: "process.run_failed",
    subjectKind: "process_run",
    subjectId: null,
    actor: null,
    payload: {},
    attempt: 1,
    dedupeKey: null,
    source: "processes",
    untrusted: false,
    occurredAt: "2026-12-30T12:00:00.000Z",
    ...overrides,
  };
}

async function listGroupItems(dedupeKey: string) {
  return server.deps.db
    .select()
    .from(decisionItems)
    .where(and(eq(decisionItems.workspaceId, ws), eq(decisionItems.dedupeKey, dedupeKey)));
}

async function seedFailedRun(opts: {
  sectorId: string;
  name: string;
  errorCode: string;
  error: string;
  stepId: string;
  stepError?: string;
}) {
  const { db } = server.deps;
  const processId = newId("prc");
  const runId = newId("prun");
  const author: ActorRef = { type: "person", id: ownerId };
  await db.insert(processes).values({
    id: processId,
    workspaceId: ws,
    sectorId: opts.sectorId,
    name: opts.name,
    status: "active",
    version: 1,
  });
  await db
    .insert(processVersions)
    .values({ id: newId("prv"), workspaceId: ws, processId, n: 1, spec: {}, specHash: "h", author });
  await db.insert(processRuns).values({
    id: runId,
    workspaceId: ws,
    sectorId: opts.sectorId,
    processId,
    version: 1,
    status: "failed",
    trigger: "manual",
    workflowId: `proc:${runId}`,
    errorCode: opts.errorCode,
    error: opts.error,
    finishedAt: new Date("2026-12-30T12:05:00.000Z"),
  });
  await db.insert(processRunSteps).values([
    {
      id: newId("pstep"),
      workspaceId: ws,
      runId,
      stepId: "earlier-ok",
      attempt: 1,
      kind: "connector",
      status: "succeeded",
      finishedAt: new Date("2026-12-30T12:03:00.000Z"),
    },
    {
      id: newId("pstep"),
      workspaceId: ws,
      runId,
      stepId: opts.stepId,
      attempt: 1,
      kind: "connector",
      status: "failed",
      error: opts.stepError ?? opts.error,
      finishedAt: new Date("2026-12-30T12:05:00.000Z"),
    },
  ]);
  return { processId, runId };
}

describe("process failure incident grouping", () => {
  test("groups 40 identical failures into one pending item with capped affectedRunIds and preserved firstSeenAt", async () => {
    const baseMs = Date.parse("2026-12-30T10:00:00.000Z");
    const runIds: string[] = [];
    let lastResult = null;
    for (let i = 0; i < 40; i++) {
      const runId = `prun_burst_${i + 1}`;
      runIds.push(runId);
      const occurredAt = new Date(baseMs + i * 1_000).toISOString();
      lastResult = await recordProcessFailureIncident(
        server.deps,
        makeEvent({
          occurredAt,
          subjectId: runId,
          payload: {
            processRunId: runId,
            errorCode: "connector.timeout",
            resource: "stripe",
            error: `timeout #${i + 1}`,
          },
        }),
      );
      expect(lastResult.created).toBe(i === 0);
      expect(lastResult.updated).toBe(i > 0);
    }

    const dedupeKey = failureIncidentDedupeKey(sectorA, "connector.timeout", "stripe");
    const rows = await listGroupItems(dedupeKey);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (!row) throw new Error("missing incident row");

    expect(row.status).toBe("pending");
    expect(row.kind).toBe("process_ask");
    expect(row.subjectKind).toBe(FAILURE_INCIDENT_SUBJECT_KIND);
    expect(row.subjectId).toBe("connector.timeout:stripe");
    expect(row.processRunId).toBeNull();
    expect(row.summary).toBe("40 occurrences on stripe (connector.timeout)");

    const group = row.payload.incidentGroup as Record<string, unknown>;
    expect(group.errorCode).toBe("connector.timeout");
    expect(group.resource).toBe("stripe");
    expect(group.occurrenceCount).toBe(40);
    expect(group.bulkRetryAllowed).toBe(true);
    expect(group.affectedRunIds).toEqual(runIds.slice(-MAX_AFFECTED_RUN_IDS));
    expect(group.firstSeenAt).toBe(new Date(baseMs).toISOString());
    expect(group.lastSeenAt).toBe(new Date(baseMs + 39_000).toISOString());
    expect(row.payload.bulkRetryAllowed).toBe(true);
    expect(row.payload.options).toEqual(["retry_all", "dismiss"]);
    expect(row.payload.allowFreeText).toBe(false);
    expect(row.payload.error).toBe("timeout #40");

    const brief = row.payload.brief as DecisionBrief;
    expect(brief.recommendation).toBe("retry_all");
    expect(brief.options.map((o) => o.choice)).toEqual(["retry_all", "dismiss"]);
    expect(brief.evidence.length).toBeGreaterThanOrEqual(4);
  });

  test("separates distinct resources, errorCodes, and sectors while normalizing segments", async () => {
    expect(normalizeIncidentSegment("  rate: limit \t hit ")).toBe("rate_limit_hit");
    const cases = [
      { sectorId: sectorA, errorCode: "rate: limit", resource: "slack api" },
      { sectorId: sectorA, errorCode: "rate: limit", resource: "github api" },
      { sectorId: sectorA, errorCode: "auth.expired", resource: "slack api" },
      { sectorId: sectorB, errorCode: "rate: limit", resource: "slack api" },
    ];
    const ids = new Set<string>();
    for (const c of cases) {
      const res = await recordProcessFailureIncident(
        server.deps,
        makeEvent({
          sectorId: c.sectorId,
          payload: { errorCode: c.errorCode, resource: c.resource },
        }),
      );
      expect(res.created).toBe(true);
      expect(res.row.dedupeKey).toBe(failureIncidentDedupeKey(c.sectorId, c.errorCode, c.resource));
      expect(res.row.subjectId).toBe(
        `${normalizeIncidentSegment(c.errorCode)}:${normalizeIncidentSegment(c.resource)}`,
      );
      expect(res.row.summary).toBe(
        `1 occurrence on ${normalizeIncidentSegment(c.resource)} (${normalizeIncidentSegment(c.errorCode)})`,
      );
      ids.add(res.row.id);
    }
    expect(ids.size).toBe(cases.length);
  });

  test("marks process.effect_unknown as non-bulk-retryable without retry_all or approve options", async () => {
    const res = await recordProcessFailureIncident(
      server.deps,
      makeEvent({
        payload: {
          processRunId: "prun_unknown_1",
          errorCode: EFFECT_UNKNOWN_ERROR_CODE,
          connectorId: "charge-card",
          error: "timeout after request write",
        },
      }),
    );

    expect(res.created).toBe(true);
    expect(res.row.payload.bulkRetryAllowed).toBe(false);
    expect(res.row.payload.options).toEqual(["inspect_manually", "dismiss"]);
    expect(res.row.payload.options).not.toContain("retry_all");
    expect(res.row.payload.options).not.toContain("approve");

    const group = res.row.payload.incidentGroup as Record<string, unknown>;
    expect(group.bulkRetryAllowed).toBe(false);
    expect(group.resource).toBe("charge-card");

    const brief = res.row.payload.brief as DecisionBrief;
    expect(brief.whyNow.toLowerCase()).toContain("unknown");
    expect(brief.whyNow.toLowerCase()).toContain("bulk retry");
    expect(brief.options.map((o) => o.choice)).toEqual(["inspect_manually", "dismiss"]);
    expect(brief.recommendation).toBe("inspect_manually");
    expect(Array.isArray(brief.evidence)).toBe(true);
    expect(typeof brief.ifIgnored).toBe("string");
    expect(typeof brief.question).toBe("string");
  });

  test("enriches sparse motor-read events from processRuns, processRunSteps, and processes", async () => {
    const seeded = await seedFailedRun({
      sectorId: sectorA,
      name: "Invoice Sync",
      errorCode: "connector.unavailable",
      error: "503 from ERP",
      stepId: "push-invoice",
      stepError: "ERP gateway 503",
    });

    const res = await recordProcessFailureIncident(
      server.deps,
      makeEvent({
        subjectId: seeded.runId,
        payload: {
          processRunId: seeded.runId,
          processId: seeded.processId,
          status: "failed",
          mode: "live",
          trigger: "manual",
        },
      }),
    );

    expect(res.created).toBe(true);
    expect(res.row.processRunId).toBeNull();
    expect(res.row.payload.errorCode).toBe("connector.unavailable");
    expect(res.row.payload.resource).toBe("push-invoice");
    expect(res.row.payload.stepId).toBe("push-invoice");
    expect(res.row.payload.processId).toBe(seeded.processId);
    expect(res.row.payload.error).toBe("503 from ERP");
    const brief = res.row.payload.brief as DecisionBrief;
    expect(brief.evidence.some((e) => e.kind === "process" && e.label === "Invoice Sync")).toBe(true);
  });

  test("serializes concurrent deliveries without duplication and ignores exact event redelivery", async () => {
    const total = 10;
    const baseMs = Date.parse("2026-12-30T11:00:00.000Z");
    const events = Array.from({ length: total }, (_, i) =>
      makeEvent({
        id: `evt_conc_${i + 1}`,
        occurredAt: new Date(baseMs + i * 500).toISOString(),
        payload: {
          processRunId: `prun_conc_${i + 1}`,
          errorCode: "connector.rate_limited",
          tool: "hubspot.upsert",
        },
      }),
    );

    await Promise.all(events.map((ev) => recordProcessFailureIncident(server.deps, ev)));
    const dedupeKey = failureIncidentDedupeKey(sectorA, "connector.rate_limited", "hubspot.upsert");
    const rows = await listGroupItems(dedupeKey);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (!row) throw new Error("missing concurrent incident row");

    const group = row.payload.incidentGroup as Record<string, unknown>;
    expect(group.occurrenceCount).toBe(total);
    expect((group.affectedRunIds as string[]).length).toBe(total);
    expect(group.firstSeenAt).toBe(new Date(baseMs).toISOString());
    expect(group.lastSeenAt).toBe(new Date(baseMs + (total - 1) * 500).toISOString());

    const lastEvent = events[events.length - 1];
    if (!lastEvent) throw new Error("missing last event");
    const redelivery = await recordProcessFailureIncident(server.deps, lastEvent);
    expect(redelivery.created).toBe(false);
    expect(redelivery.updated).toBe(false);
    const afterRedelivery = (await listGroupItems(dedupeKey))[0];
    if (!afterRedelivery) throw new Error("missing redelivery row");
    expect((afterRedelivery.payload.incidentGroup as Record<string, unknown>).occurrenceCount).toBe(total);
  });

  test("subscriber is registered, ignores non-failure events, and emits decisionChanged on create/update", async () => {
    const names = serverSubscribers(server.deps, {
      wakeTarget: () => ({ wake: async () => {} }),
    } as never).map((s) => s.name);
    expect(names).toContain("decisions.process_failures");

    const emitted: { workspaceId: string; event: RealtimeEvent }[] = [];
    const deps = {
      ...server.deps,
      hub: Object.assign(Object.create(Object.getPrototypeOf(server.deps.hub)), server.deps.hub, {
        toWorkspace: (workspaceId: string, event: RealtimeEvent) => {
          emitted.push({ workspaceId, event });
        },
        toUser: (workspaceId: string, _userId: string, event: RealtimeEvent) => {
          emitted.push({ workspaceId, event });
        },
      }),
    };
    const sub = processFailureDecisions(deps);
    await sub.handle(
      makeEvent({ type: "process.run_completed", payload: { errorCode: "x", resource: "y" } }),
    );
    expect(emitted).toHaveLength(0);

    const firstEvent = makeEvent({
      id: "evt_sub_1",
      sectorId: sectorB,
      payload: { processRunId: "prun_sub_1", errorCode: "connector.timeout", resource: "zendesk" },
    });
    await sub.handle(firstEvent);
    expect(emitted.some((e) => e.event.type === "decision.updated")).toBe(true);

    emitted.length = 0;
    await sub.handle(firstEvent);
    expect(emitted).toHaveLength(0);

    await sub.handle(
      makeEvent({
        id: "evt_sub_2",
        sectorId: sectorB,
        payload: { processRunId: "prun_sub_2", errorCode: "connector.timeout", resource: "zendesk" },
      }),
    );
    expect(emitted.some((e) => e.event.type === "decision.updated")).toBe(true);
  });

  test("advances updatedAt monotonically when the clock returns the same timestamp", async () => {
    const fixedDate = new Date("2026-12-30T12:00:00.000Z");
    const fixedDeps = { ...server.deps, now: () => fixedDate };
    const first = await recordProcessFailureIncident(
      fixedDeps,
      makeEvent({
        id: "evt_mono_1",
        payload: { processRunId: "prun_mono_1", errorCode: "connector.timeout", resource: "mono-api" },
      }),
    );
    const second = await recordProcessFailureIncident(
      fixedDeps,
      makeEvent({
        id: "evt_mono_2",
        payload: { processRunId: "prun_mono_2", errorCode: "connector.timeout", resource: "mono-api" },
      }),
    );
    expect(first.created).toBe(true);
    expect(second.updated).toBe(true);
    expect(second.row.updatedAt.getTime()).toBeGreaterThan(first.row.updatedAt.getTime());
  });

  test("ignores redelivered event ids after the incident is closed, but opens a new one for new events", async () => {
    const firstEvent = makeEvent({
      id: "evt_closed_1",
      payload: { processRunId: "prun_closed_1", errorCode: "connector.timeout", resource: "closed-api" },
    });
    const first = await recordProcessFailureIncident(server.deps, firstEvent);
    expect(first.created).toBe(true);
    await server.deps.db
      .update(decisionItems)
      .set({ status: "dismissed", resolvedAt: new Date(), updatedAt: new Date() })
      .where(eq(decisionItems.id, first.row.id));

    const redelivery = await recordProcessFailureIncident(server.deps, firstEvent);
    expect(redelivery.created).toBe(false);
    expect(redelivery.updated).toBe(false);
    expect(redelivery.row.id).toBe(first.row.id);

    const key = failureIncidentDedupeKey(sectorA, "connector.timeout", "closed-api");
    expect((await listGroupItems(key)).filter((row) => row.status === "pending")).toHaveLength(0);

    const next = await recordProcessFailureIncident(
      server.deps,
      makeEvent({
        id: "evt_closed_2",
        payload: { processRunId: "prun_closed_2", errorCode: "connector.timeout", resource: "closed-api" },
      }),
    );
    expect(next.created).toBe(true);
    expect(next.row.id).not.toBe(first.row.id);
    expect((next.row.payload.incidentGroup as Record<string, unknown>).occurrenceCount).toBe(1);
  });
});
