import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { ProcessLaunchPort } from "@vanr/contract";
import { datedPriceBook } from "@vanr/core/usage";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import {
  ModelError,
  type ModelEvent,
  type ModelProvider,
  type ModelRequest,
  type Usage,
} from "@vanr/engine/models/types";
import { and, asc, eq, sql } from "drizzle-orm";
import { type ScriptedDesk, scriptedDesk } from "../../test/desk-kit";
import { deskWorld } from "../../test/desk-runtime-scenarios";
import { SERVER_TEST_MS, settle, type signedIn, startTestServer } from "../../test/harness";
import { call, ws } from "../../test/route-calls";
import { memberOf } from "../../test/seed";
import { loadConfig } from "../config";
import { toBusEvent } from "../events/bus";
import {
  bindDeskRuntime,
  type DeskModelPort,
  resetDeskRuntimeForTest,
  saveDeskOutcome,
} from "../integrations/desk-compiler";
import { createProviderLookup } from "../models";
import { seesNotificationSource } from "../notify/access";
import { listNotifications } from "../notify/notifications";
import type { RunningServer } from "../server";
import { persistAndAdmitInboundMessage } from "./admission";
import { resolveDeskAutoReplyDeadlineMs } from "./context";
import { updateDeskConversationWithProvenance } from "./escalation";
import {
  acquireCredentialExecution,
  classifyCredentialHealthError,
  computeCredentialFingerprint,
  configureDeskCredentialHealthForTest,
  DESK_PROVIDER_INCIDENT,
  DESK_PROVIDER_RECOVERED,
  emitCredentialIncidentAlertOnce,
  emitCredentialRecoveredAlert,
  recordCredentialFailure,
  recordCredentialSuccess,
  WORKSPACE_PRIMARY_CREDENTIAL_KEY,
  wakeWaitingProviderTurnsInTx,
} from "./health";
import { notifyDeskProviderIncident } from "./notify";
import { deskOutcomes } from "./outcomes";
import { settleProviderBlockedTurn } from "./turn-errors";
import { processDueDeskTurns } from "./turn-worker";
import {
  claimNextDeskTurn,
  configureDeskTurnLimitsForTest,
  escalateClaimedDeskTurn,
  spawnFollowUpTurnInTx,
} from "./turns";

const {
  credentials,
  deskCredentialHealth,
  deskTurnAttempts,
  deskTurns,
  domainEvents,
  externalConversations: convs,
  externalMessages: msgs,
  members,
  notifications,
  sectorGrants,
  sectorMembers,
  sectors,
  workspaces,
} = schema;

const BASE_USAGE: Usage = {
  inputTokens: 100,
  cachedTokens: 10,
  cacheWriteTokens: 10,
  cacheWrite1hTokens: 10,
  outputTokens: 20,
};

const noopLauncher: ProcessLaunchPort = {
  async launch() {
    return { ok: false, reason: "not_found" };
  },
};

const okFetch: typeof fetch = Object.assign(async () => Response.json({ ok: true }), {
  preconnect: () => {},
});

function textOf(req: ModelRequest): string {
  const first = req.messages[0]?.content.find((c) => c.type === "text");
  return first?.type === "text" ? first.text : "";
}

function scriptedPort(
  fn: (input: {
    credentialId: string | null | undefined;
    model: string | null;
    req: ModelRequest;
  }) => Promise<string> | string,
): DeskModelPort {
  return {
    async resolve({ model, credentialId }) {
      const provider: ModelProvider = {
        kind: "anthropic",
        keySource: "workspace",
        async *stream(req: ModelRequest): AsyncIterable<ModelEvent> {
          const text = await fn({ credentialId, model, req });
          yield {
            type: "turn",
            content: [{ type: "text", text }],
            raw: null,
            stop: "end_turn",
            usage: BASE_USAGE,
          };
        },
      };
      return { provider, model: model ?? "claude-haiku-5-5", test: true };
    },
  };
}

async function createAndGrantCredential(
  server: RunningServer,
  actor: Awaited<ReturnType<typeof signedIn>>,
  workspaceId: string,
  sectorId: string,
  opts: { label: string; apiKey: string; grant?: boolean },
): Promise<string> {
  const created = await call(actor, "POST", `${ws(workspaceId)}/credentials`, {
    label: opts.label,
    provider: "anthropic",
    apiKey: opts.apiKey,
  });
  expect(created.status).toBe(201);
  const credId = created.body.id as string;
  if (opts.grant !== false) {
    await server.deps.db.insert(sectorGrants).values({
      id: newId("sgr"),
      workspaceId,
      sectorId,
      resourceKind: "credential",
      resourceId: credId,
      mode: "use",
    });
  }
  return credId;
}

async function setSectorCredential(server: RunningServer, sectorId: string, credentialId: string | null) {
  const [sector] = await server.deps.db.select().from(sectors).where(eq(sectors.id, sectorId));
  if (!sector) throw new Error("sector missing");
  await server.deps.db
    .update(sectors)
    .set({ executionProfile: { ...sector.executionProfile, credentialId } })
    .where(eq(sectors.id, sectorId));
}

async function credentialRow(server: RunningServer, credentialId: string) {
  const [row] = await server.deps.db.select().from(credentials).where(eq(credentials.id, credentialId));
  if (!row) throw new Error("credential missing");
  return row;
}

async function healthRow(server: RunningServer, workspaceId: string, credentialKey: string) {
  const [row] = await server.deps.db
    .select()
    .from(deskCredentialHealth)
    .where(
      and(
        eq(deskCredentialHealth.workspaceId, workspaceId),
        eq(deskCredentialHealth.credentialKey, credentialKey),
      ),
    );
  return row ?? null;
}

async function admitInbound(
  server: RunningServer,
  bridge: typeof schema.externalBridges.$inferSelect,
  opts: { phone: string; id: string; body: string; now?: Date },
) {
  const persisted = await server.deps.db.transaction((tx) =>
    persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
      bridge,
      externalMessageId: opts.id,
      externalKey: `chat:${opts.phone}`,
      contactHandle: opts.phone,
      contactName: `Contact ${opts.phone}`,
      body: opts.body,
      preview: opts.body,
      attachments: [],
      meta: { source: `external:uazapi:${bridge.id}:${opts.phone}` },
      target: opts.phone,
      isGroup: false,
      now: opts.now ?? server.deps.now(),
    }),
  );
  if (persisted.kind !== "created" || !persisted.turn) {
    throw new Error(`expected created turn, got ${persisted.kind}`);
  }
  return { ...persisted, turn: persisted.turn };
}

describe("desk credential health, opt-in fallback, alerts, and autoReplyDeadlineAt", () => {
  let server: RunningServer;
  let model: ScriptedDesk;

  beforeAll(async () => {
    server = await startTestServer({
      fetchExternal: okFetch,
      env: { ALLOW_PRIVATE_NETWORKS: "true", ALLOW_PLAINTEXT_INTEGRATIONS: "true" },
    });
    model = scriptedDesk();
    bindDeskRuntime(server.deps, { model: model.port });
  }, SERVER_TEST_MS);

  afterEach(() => {
    configureDeskCredentialHealthForTest();
    configureDeskTurnLimitsForTest();
    bindDeskRuntime(server.deps, { model: model.port });
  });

  afterAll(async () => {
    configureDeskCredentialHealthForTest();
    configureDeskTurnLimitsForTest();
    resetDeskRuntimeForTest(server.deps);
    await server?.stop();
  }, SERVER_TEST_MS);

  test(
    "401 incident dedupe: 401/403 open immediately with one alert, 5xx opens at threshold, bad_request stays healthy",
    async () => {
      configureDeskCredentialHealthForTest({
        failureThreshold: 3,
        authCooldownMs: 60_000,
        providerCooldownMs: 30_000,
        probeLeaseMs: 30_000,
      });
      configureDeskTurnLimitsForTest({
        transientBackoffBaseMs: 10,
        transientBackoffMaxMs: 20,
        fatalRetryDelayMs: 10,
      });
      const world = await deskWorld(server, model, { debounceMs: 0 });
      const wsAdmin = await memberOf(
        server,
        world.workspaceId,
        "Admin",
        `adm-${world.tag}@health.test`,
        "admin",
      );
      const lead = await memberOf(server, world.workspaceId, "Lead", `lead-${world.tag}@health.test`);
      await server.deps.db.insert(sectorMembers).values({
        workspaceId: world.workspaceId,
        sectorId: world.sectorId,
        userId: lead.user.id,
        role: "lead",
      });
      const credId = await createAndGrantCredential(server, world.admin, world.workspaceId, world.sectorId, {
        label: "Primary Anthropic",
        apiKey: "sk-ant-primary-401-test",
      });
      await setSectorCredential(server, world.sectorId, credId);
      expect((await world.patch({ audienceMode: "open" })).status).toBe(200);
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("bridge missing");

      let providerCalls = 0;
      bindDeskRuntime(server.deps, {
        model: scriptedPort(() => {
          providerCalls++;
          throw new ModelError("auth", "401 Unauthorized", undefined, undefined, 401);
        }),
      });

      const p1 = await admitInbound(server, bridge, {
        phone: "5511911000001",
        id: `m1-${world.tag}`,
        body: "First question",
      });
      const p2 = await admitInbound(server, bridge, {
        phone: "5511911000002",
        id: `m2-${world.tag}`,
        body: "Second question",
      });
      await server.deps.db
        .update(deskTurns)
        .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(deskTurns.bridgeId, bridge.id));

      await processDueDeskTurns(server.deps, { conversationId: p1.conv.id });
      await processDueDeskTurns(server.deps, { conversationId: p2.conv.id });
      await settle(server);

      expect(providerCalls).toBe(1);
      const credentialKey = `cred:${credId}`;
      const opened = await healthRow(server, world.workspaceId, credentialKey);
      expect(opened?.state).toBe("open");
      expect(opened?.lastErrorStatus).toBe(401);
      expect(opened?.incidentId).not.toBeNull();
      expect(opened?.incidentNotifiedAt).not.toBeNull();
      if (!opened?.incidentId) throw new Error("expected incidentId");

      const replayed = await emitCredentialIncidentAlertOnce(server.deps, {
        workspaceId: world.workspaceId,
        credentialKey,
        credentialId: credId,
        incidentId: opened.incidentId,
        label: "Primary Anthropic",
        sectorId: world.sectorId,
        errorCode: "auth",
        errorStatus: 401,
      });
      expect(replayed).toBe(false);

      const turns = await server.deps.db.select().from(deskTurns).where(eq(deskTurns.bridgeId, bridge.id));
      expect(turns.map((t) => t.status)).toEqual(["waiting_provider", "waiting_provider"]);
      expect(turns.every((t) => t.outcomeKind !== "handoff")).toBe(true);

      const incidentRows = await server.deps.db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.workspaceId, world.workspaceId),
            eq(notifications.kind, "desk_provider_incident"),
          ),
        );
      const expectedUsers = [world.admin.user.id, wsAdmin.user.id, lead.user.id].sort();
      expect(incidentRows.map((n) => n.userId).sort()).toEqual(expectedUsers);
      expect(incidentRows.every((n) => n.count === 1)).toBe(true);
      expect(incidentRows.some((n) => n.userId === world.member.user.id)).toBe(false);

      const cred403Key = `cred:403-${world.tag}`;
      const auth403 = classifyCredentialHealthError(
        new ModelError("auth", "403 Forbidden", undefined, undefined, 403),
        false,
      );
      expect(auth403).toEqual({
        affectsHealth: true,
        immediateOpen: true,
        errorCode: "auth",
        errorStatus: 403,
      });
      const r403 = await recordCredentialFailure(server.deps.db, {
        workspaceId: world.workspaceId,
        credentialKey: cred403Key,
        credentialId: null,
        credentialFingerprint: "fp-403",
        ...auth403,
        probeToken: null,
      });
      expect(r403.opened).toBe(true);
      expect(r403.shouldNotifyIncident).toBe(true);
      expect((await healthRow(server, world.workspaceId, cred403Key))?.lastErrorStatus).toBe(403);

      const cred5xxKey = `cred:5xx-${world.tag}`;
      const err503 = classifyCredentialHealthError(
        new ModelError("overloaded", "503", undefined, undefined, 503),
        false,
      );
      expect(err503).toEqual({
        affectsHealth: true,
        immediateOpen: false,
        errorCode: "overloaded",
        errorStatus: 503,
      });
      const f1 = await recordCredentialFailure(server.deps.db, {
        workspaceId: world.workspaceId,
        credentialKey: cred5xxKey,
        credentialId: null,
        credentialFingerprint: "fp-5xx",
        ...err503,
        probeToken: null,
      });
      expect(f1.opened).toBe(false);
      expect((await healthRow(server, world.workspaceId, cred5xxKey))?.consecutiveFailures).toBe(1);

      await recordCredentialSuccess(server.deps.db, {
        workspaceId: world.workspaceId,
        credentialKey: cred5xxKey,
        credentialFingerprint: "fp-5xx",
        probeToken: null,
      });
      expect((await healthRow(server, world.workspaceId, cred5xxKey))?.consecutiveFailures).toBe(0);

      const f2 = await recordCredentialFailure(server.deps.db, {
        workspaceId: world.workspaceId,
        credentialKey: cred5xxKey,
        credentialId: null,
        credentialFingerprint: "fp-5xx",
        ...err503,
        probeToken: null,
      });
      const f3 = await recordCredentialFailure(server.deps.db, {
        workspaceId: world.workspaceId,
        credentialKey: cred5xxKey,
        credentialId: null,
        credentialFingerprint: "fp-5xx",
        ...err503,
        probeToken: null,
      });
      expect(f2.opened).toBe(false);
      expect(f3.opened).toBe(false);
      expect((await healthRow(server, world.workspaceId, cred5xxKey))?.state).toBe("healthy");
      expect((await healthRow(server, world.workspaceId, cred5xxKey))?.consecutiveFailures).toBe(2);

      const f4 = await recordCredentialFailure(server.deps.db, {
        workspaceId: world.workspaceId,
        credentialKey: cred5xxKey,
        credentialId: null,
        credentialFingerprint: "fp-5xx",
        ...err503,
        probeToken: null,
      });
      expect(f4.opened).toBe(true);
      expect(f4.shouldNotifyIncident).toBe(true);
      expect((await healthRow(server, world.workspaceId, cred5xxKey))?.state).toBe("open");
      expect((await healthRow(server, world.workspaceId, cred5xxKey))?.lastErrorStatus).toBe(503);

      const credBadKey = `cred:bad-${world.tag}`;
      const badReq = classifyCredentialHealthError(new ModelError("bad_request", "invalid body"), false);
      expect(badReq.affectsHealth).toBe(false);
      const badRow = await healthRow(server, world.workspaceId, credBadKey);
      expect(badRow).toBeNull();
    },
    SERVER_TEST_MS,
  );

  test(
    "half-open single probe enforces lease takeover, skips duplicate incident on failed probe, and emits one recovery alert",
    async () => {
      configureDeskCredentialHealthForTest({
        failureThreshold: 3,
        authCooldownMs: 60_000,
        providerCooldownMs: 30_000,
        probeLeaseMs: 30_000,
      });
      const world = await deskWorld(server, model, { debounceMs: 0 });
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("bridge missing");
      const credId = await createAndGrantCredential(server, world.admin, world.workspaceId, world.sectorId, {
        label: "Probe Cred",
        apiKey: "sk-ant-probe-key-001",
      });
      await setSectorCredential(server, world.sectorId, credId);
      const row = await credentialRow(server, credId);
      const credentialKey = `cred:${credId}`;
      const fingerprint = computeCredentialFingerprint({ kind: "credential", row });
      const identity = {
        workspaceId: world.workspaceId,
        credentialKey,
        credentialId: credId,
        credentialFingerprint: fingerprint,
      };

      const opened = await recordCredentialFailure(server.deps.db, {
        ...identity,
        errorCode: "auth",
        errorStatus: 401,
        immediateOpen: true,
        probeToken: null,
      });
      expect(opened.opened).toBe(true);
      expect(opened.shouldNotifyIncident).toBe(true);
      if (!opened.incidentId) throw new Error("expected incidentId");

      const notified = await emitCredentialIncidentAlertOnce(server.deps, {
        ...identity,
        incidentId: opened.incidentId,
        label: "Probe Cred",
        sectorId: world.sectorId,
        errorCode: "auth",
        errorStatus: 401,
      });
      expect(notified).toBe(true);

      const waiting = await admitInbound(server, bridge, {
        phone: "5511900000001",
        id: `probe-wait-${world.tag}`,
        body: "Hello during outage",
      });
      await server.deps.db
        .update(deskTurns)
        .set({
          status: "waiting_provider",
          availableAt: sql`clock_timestamp() + interval '10 minutes'`,
        })
        .where(eq(deskTurns.id, waiting.turn.id));

      await server.deps.db
        .update(deskCredentialHealth)
        .set({ cooldownUntil: sql`clock_timestamp() - interval '1 second'` })
        .where(
          and(
            eq(deskCredentialHealth.workspaceId, world.workspaceId),
            eq(deskCredentialHealth.credentialKey, credentialKey),
          ),
        );

      const first = await acquireCredentialExecution(server.deps.db, identity);
      expect(first.kind).toBe("proceed");
      if (first.kind !== "proceed" || first.mode !== "half_open_probe") {
        throw new Error("expected first half_open_probe");
      }
      expect(first.probeToken.length).toBeGreaterThan(0);

      const second = await acquireCredentialExecution(server.deps.db, identity);
      expect(second.kind).toBe("blocked");
      if (second.kind !== "blocked") throw new Error("expected blocked");
      expect(second.state).toBe("half_open");

      await server.deps.db
        .update(deskCredentialHealth)
        .set({ probeLeaseUntil: sql`clock_timestamp() - interval '1 second'` })
        .where(
          and(
            eq(deskCredentialHealth.workspaceId, world.workspaceId),
            eq(deskCredentialHealth.credentialKey, credentialKey),
          ),
        );

      const takeover = await acquireCredentialExecution(server.deps.db, identity);
      expect(takeover.kind).toBe("proceed");
      if (takeover.kind !== "proceed" || takeover.mode !== "half_open_probe") {
        throw new Error("expected takeover half_open_probe");
      }
      expect(takeover.probeToken).not.toBe(first.probeToken);

      const staleFail = await recordCredentialFailure(server.deps.db, {
        ...identity,
        errorCode: "auth",
        errorStatus: 401,
        immediateOpen: true,
        probeToken: first.probeToken,
      });
      expect(staleFail.shouldNotifyIncident).toBe(false);
      expect((await healthRow(server, world.workspaceId, credentialKey))?.probeToken).toBe(
        takeover.probeToken,
      );

      const probeFailed = await recordCredentialFailure(server.deps.db, {
        ...identity,
        errorCode: "auth",
        errorStatus: 401,
        immediateOpen: true,
        probeToken: takeover.probeToken,
      });
      expect(probeFailed.opened).toBe(true);
      expect(probeFailed.incidentId).toBe(opened.incidentId);
      expect(probeFailed.shouldNotifyIncident).toBe(false);
      const reopened = await healthRow(server, world.workspaceId, credentialKey);
      expect(reopened?.state).toBe("open");
      expect(reopened?.probeToken).toBeNull();
      expect(reopened?.cooldownUntil && reopened.cooldownUntil.getTime() > Date.now()).toBe(true);

      await server.deps.db
        .update(deskCredentialHealth)
        .set({ cooldownUntil: sql`clock_timestamp() - interval '1 second'` })
        .where(
          and(
            eq(deskCredentialHealth.workspaceId, world.workspaceId),
            eq(deskCredentialHealth.credentialKey, credentialKey),
          ),
        );

      const finalProbe = await acquireCredentialExecution(server.deps.db, identity);
      if (finalProbe.kind !== "proceed" || finalProbe.mode !== "half_open_probe") {
        throw new Error("expected final half_open_probe");
      }

      const success = await recordCredentialSuccess(server.deps.db, {
        ...identity,
        probeToken: finalProbe.probeToken,
      });
      expect(success).toEqual({ recovered: true, incidentId: opened.incidentId });
      expect((await healthRow(server, world.workspaceId, credentialKey))?.state).toBe("healthy");

      const [wokenTurn] = await server.deps.db
        .select()
        .from(deskTurns)
        .where(eq(deskTurns.id, waiting.turn.id));
      expect(wokenTurn && wokenTurn.availableAt.getTime() <= Date.now() + 2_000).toBe(true);

      await emitCredentialRecoveredAlert(server.deps, {
        ...identity,
        incidentId: opened.incidentId,
        label: "Probe Cred",
        sectorId: world.sectorId,
      });
      const replaySuccess = await recordCredentialSuccess(server.deps.db, {
        ...identity,
        probeToken: finalProbe.probeToken,
      });
      expect(replaySuccess).toEqual({ recovered: false, incidentId: null });
      await emitCredentialRecoveredAlert(server.deps, {
        ...identity,
        incidentId: opened.incidentId,
        label: "Probe Cred",
        sectorId: world.sectorId,
      });

      const incidentNotices = await server.deps.db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.workspaceId, world.workspaceId),
            eq(notifications.kind, "desk_provider_incident"),
          ),
        );
      expect(incidentNotices).toHaveLength(1);
      expect(incidentNotices[0]?.count).toBe(1);
      expect(incidentNotices[0]?.doneAt).not.toBeNull();

      const recoveredNotices = await server.deps.db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.workspaceId, world.workspaceId),
            eq(notifications.kind, "desk_provider_recovered"),
          ),
        );
      expect(recoveredNotices).toHaveLength(1);
      expect(recoveredNotices[0]?.count).toBe(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "rotating a credential resets health, emits recovery alert, and wakes waiting turns; revoking does not emit recovery",
    async () => {
      const world = await deskWorld(server, model, { debounceMs: 0 });
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("bridge missing");
      const credId = await createAndGrantCredential(server, world.admin, world.workspaceId, world.sectorId, {
        label: "Rotatable Key",
        apiKey: "sk-ant-old-bad-key-1234",
      });
      await setSectorCredential(server, world.sectorId, credId);
      const beforeRow = await credentialRow(server, credId);
      const beforeFingerprint = computeCredentialFingerprint({ kind: "credential", row: beforeRow });

      let shouldFail = true;
      bindDeskRuntime(server.deps, {
        model: scriptedPort(() => {
          if (shouldFail) throw new ModelError("auth", "401 Unauthorized", undefined, undefined, 401);
          return "Recovered after rotation";
        }),
      });

      const p1 = await admitInbound(server, bridge, {
        phone: "5511900000001",
        id: `rot-1-${world.tag}`,
        body: "Need help",
      });
      await server.deps.db
        .update(deskTurns)
        .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(deskTurns.id, p1.turn.id));
      await processDueDeskTurns(server.deps, { conversationId: p1.conv.id });
      await settle(server);

      const credentialKey = `cred:${credId}`;
      expect((await healthRow(server, world.workspaceId, credentialKey))?.state).toBe("open");
      const [waitingTurn] = await server.deps.db.select().from(deskTurns).where(eq(deskTurns.id, p1.turn.id));
      expect(waitingTurn?.status).toBe("waiting_provider");

      shouldFail = false;
      const rotated = await call(world.admin, "POST", `${world.w}/credentials/${credId}/rotate`, {
        apiKey: "sk-ant-new-good-key-5678",
      });
      expect(rotated.status).toBe(200);
      await settle(server);

      const afterHealth = await healthRow(server, world.workspaceId, credentialKey);
      expect(afterHealth?.state).toBe("healthy");
      expect(afterHealth?.credentialFingerprint).not.toBe(beforeFingerprint);
      expect(afterHealth?.recoveredAt).not.toBeNull();

      expect((await world.outbound(p1.conv.id)).map((m) => m.body)).toEqual(["Recovered after rotation"]);

      const recAfterRotate = await server.deps.db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.workspaceId, world.workspaceId),
            eq(notifications.kind, "desk_provider_recovered"),
          ),
        );
      expect(recAfterRotate).toHaveLength(1);
      expect(recAfterRotate[0]?.count).toBe(1);

      const cred2Id = await createAndGrantCredential(server, world.admin, world.workspaceId, world.sectorId, {
        label: "Revocable Key",
        apiKey: "sk-ant-revoke-key-9999",
      });
      const row2 = await credentialRow(server, cred2Id);
      const key2 = `cred:${cred2Id}`;
      const fp2 = computeCredentialFingerprint({ kind: "credential", row: row2 });
      const inc2 = await recordCredentialFailure(server.deps.db, {
        workspaceId: world.workspaceId,
        credentialKey: key2,
        credentialId: cred2Id,
        credentialFingerprint: fp2,
        errorCode: "auth",
        errorStatus: 401,
        immediateOpen: true,
        probeToken: null,
      });
      if (!inc2.incidentId) throw new Error("expected inc2.incidentId");
      await emitCredentialIncidentAlertOnce(server.deps, {
        workspaceId: world.workspaceId,
        credentialKey: key2,
        credentialId: cred2Id,
        incidentId: inc2.incidentId,
        label: "Revocable Key",
        sectorId: world.sectorId,
        errorCode: "auth",
        errorStatus: 401,
      });

      const deleted = await call(world.admin, "DELETE", `${world.w}/credentials/${cred2Id}`);
      expect(deleted.status).toBe(204);
      await settle(server);

      const recForRevoked = await server.deps.db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.workspaceId, world.workspaceId),
            eq(notifications.kind, "desk_provider_recovered"),
            sql`${notifications.source}->>'credentialKey' = ${key2}`,
          ),
        );
      expect(recForRevoked).toHaveLength(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "zero silent platform fallback: revoked, missing, null-fallback, and ungranted credentials never use platform key",
    async () => {
      const platformCalls: string[] = [];
      const realFetch = globalThis.fetch;
      const platformServer = await startTestServer({
        realModels: true,
        fetchExternal: Object.assign(
          async (input: string | URL | Request, init?: RequestInit) => {
            const url =
              typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            if (
              url.includes("anthropic") ||
              new Headers(init?.headers).get("x-api-key") === "sk-ant-platform-test"
            ) {
              platformCalls.push(url);
            }
            return Response.json({ ok: true });
          },
          { preconnect: () => {} },
        ),
        env: {
          MODEL_PROVIDER: "anthropic",
          ANTHROPIC_API_KEY: "sk-ant-platform-test",
          ALLOW_PRIVATE_NETWORKS: "true",
          ALLOW_PLAINTEXT_INTEGRATIONS: "true",
        },
      });
      globalThis.fetch = Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (url.startsWith(platformServer.url)) return realFetch(input, init);
          if (url.includes("anthropic.com")) {
            platformCalls.push(url);
            return Response.json({ error: { message: "platform key must not be called" } }, { status: 401 });
          }
          return realFetch(input, init);
        },
        { preconnect: () => {} },
      );

      try {
        const world = await deskWorld(platformServer, model, { debounceMs: 0 });
        expect((await world.patch({ audienceMode: "open" })).status).toBe(200);
        const primaryRevokedCredId = await createAndGrantCredential(
          platformServer,
          world.admin,
          world.workspaceId,
          world.sectorId,
          { label: "Workspace Primary Revoked", apiKey: "sk-ant-ws-primary-revoked", grant: false },
        );
        await platformServer.deps.db
          .update(workspaces)
          .set({ primaryCredentialId: primaryRevokedCredId })
          .where(eq(workspaces.id, world.workspaceId));
        await platformServer.deps.db
          .update(credentials)
          .set({ revokedAt: platformServer.deps.now() })
          .where(eq(credentials.id, primaryRevokedCredId));

        const resolvedPrimaryRevoked = await platformServer.deps.runtime.providerForSector(
          world.workspaceId,
          world.sectorId,
          "claude-haiku-5-5",
        );
        expect(resolvedPrimaryRevoked).toEqual({ error: "no_credential" });

        const bridge = await world.bridgeRow();
        if (!bridge) throw new Error("bridge missing");
        const p1 = await admitInbound(platformServer, bridge, {
          phone: "5511922000001",
          id: `plat-rev-${world.tag}`,
          body: "Should wait without platform key",
        });
        await platformServer.deps.db
          .update(deskTurns)
          .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
          .where(eq(deskTurns.id, p1.turn.id));
        await processDueDeskTurns(platformServer.deps, { conversationId: p1.conv.id });
        await settle(platformServer);

        expect(platformCalls).toHaveLength(0);
        expect(
          (await platformServer.deps.db.select().from(deskTurns).where(eq(deskTurns.id, p1.turn.id)))[0]
            ?.status,
        ).toBe("waiting_provider");
        const incidents = await platformServer.deps.db
          .select()
          .from(notifications)
          .where(
            and(
              eq(notifications.workspaceId, world.workspaceId),
              eq(notifications.kind, "desk_provider_incident"),
            ),
          );
        expect(incidents).toHaveLength(1);

        const revokedCredId = await createAndGrantCredential(
          platformServer,
          world.admin,
          world.workspaceId,
          world.sectorId,
          { label: "Revoked Cred", apiKey: "sk-ant-ws-revoked-0001" },
        );
        await setSectorCredential(platformServer, world.sectorId, revokedCredId);
        const revokedRes = await call(world.admin, "DELETE", `${world.w}/credentials/${revokedCredId}`);
        expect(revokedRes.status).toBe(204);
        await settle(platformServer);

        const resolvedSectorRevoked = await platformServer.deps.runtime.providerForSector(
          world.workspaceId,
          world.sectorId,
          "claude-haiku-5-5",
        );
        expect("error" in resolvedSectorRevoked).toBe(true);

        const nullFbPatch = await world.patch({
          deskConfig: { debounceMs: 0, fallbackModels: [{ credentialId: null, model: "claude-haiku-5-5" }] },
        });
        expect(nullFbPatch.status).toBe(200);
        const p2 = await admitInbound(platformServer, (await world.bridgeRow()) ?? bridge, {
          phone: "5511922000002",
          id: `plat-nullfb-${world.tag}`,
          body: "Null fallback must not hit platform key",
        });
        await platformServer.deps.db
          .update(deskTurns)
          .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
          .where(eq(deskTurns.id, p2.turn.id));
        await processDueDeskTurns(platformServer.deps, { conversationId: p2.conv.id });
        await settle(platformServer);
        expect(platformCalls).toHaveLength(0);
        expect(
          (await platformServer.deps.db.select().from(deskTurns).where(eq(deskTurns.id, p2.turn.id)))[0]
            ?.status,
        ).toBe("waiting_provider");

        const ungrantedCredId = await createAndGrantCredential(
          platformServer,
          world.admin,
          world.workspaceId,
          world.sectorId,
          { label: "Ungranted Cred", apiKey: "sk-ant-ungranted-0002", grant: false },
        );
        const ungrantedPatch = await world.patch({
          deskConfig: {
            debounceMs: 0,
            fallbackModels: [{ credentialId: ungrantedCredId, model: "claude-haiku-5-5" }],
          },
        });
        expect(ungrantedPatch.status).toBe(200);
        const ungrantedResolved = await platformServer.deps.runtime.providerForSector(
          world.workspaceId,
          world.sectorId,
          "claude-haiku-5-5",
          ungrantedCredId,
        );
        expect("error" in ungrantedResolved).toBe(true);
        const p3 = await admitInbound(platformServer, (await world.bridgeRow()) ?? bridge, {
          phone: "5511922000003",
          id: `plat-ungr-${world.tag}`,
          body: "Ungranted fallback must fail closed",
        });
        await platformServer.deps.db
          .update(deskTurns)
          .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
          .where(eq(deskTurns.id, p3.turn.id));
        await processDueDeskTurns(platformServer.deps, { conversationId: p3.conv.id });
        await settle(platformServer);
        expect(platformCalls).toHaveLength(0);
        expect(
          (await platformServer.deps.db.select().from(deskTurns).where(eq(deskTurns.id, p3.turn.id)))[0]
            ?.status,
        ).toBe("waiting_provider");

        const purgedCredId = await createAndGrantCredential(
          platformServer,
          world.admin,
          world.workspaceId,
          world.sectorId,
          { label: "Purged Cred", apiKey: "sk-ant-purged-0003" },
        );
        await setSectorCredential(platformServer, world.sectorId, purgedCredId);
        const purgeRes = await call(
          world.admin,
          "DELETE",
          `${world.w}/credentials/${purgedCredId}?purge=true`,
        );
        expect(purgeRes.status).toBe(204);
        const lookup = createProviderLookup(platformServer.deps, { forceFake: false });
        const purgedResolved = await lookup({
          workspaceId: world.workspaceId,
          credentialId: purgedCredId,
          model: "claude-haiku-5-5",
        });
        expect(purgedResolved).toEqual({ error: "no_credential" });
        const directRevoked = await lookup({
          workspaceId: world.workspaceId,
          credentialId: revokedCredId,
          model: "claude-haiku-5-5",
        });
        expect(directRevoked).toEqual({ error: "no_credential" });
        expect(platformCalls).toHaveLength(0);
      } finally {
        globalThis.fetch = realFetch;
        await platformServer.stop();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "opt-in fallback succeeds on granted secondary credential while still alerting for primary; both failing enters waiting_provider",
    async () => {
      const world = await deskWorld(server, model, { debounceMs: 0 });
      const credA = await createAndGrantCredential(server, world.admin, world.workspaceId, world.sectorId, {
        label: "Primary A",
        apiKey: "sk-ant-primary-a-0001",
      });
      const credB = await createAndGrantCredential(server, world.admin, world.workspaceId, world.sectorId, {
        label: "Fallback B",
        apiKey: "sk-ant-fallback-b-0002",
      });
      await setSectorCredential(server, world.sectorId, credA);
      expect(
        (
          await world.patch({
            audienceMode: "open",
            deskConfig: {
              debounceMs: 0,
              fallbackModels: [{ credentialId: credB, model: "claude-haiku-5-5" }],
            },
          })
        ).status,
      ).toBe(200);
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("bridge missing");

      let failB = false;
      bindDeskRuntime(server.deps, {
        model: scriptedPort(({ credentialId }) => {
          const activeCred = credentialId ?? credA;
          if (activeCred === credA) {
            throw new ModelError("auth", "401 Unauthorized", undefined, undefined, 401);
          }
          if (failB) {
            throw new ModelError("auth", "401 Fallback Unauthorized", undefined, undefined, 401);
          }
          return "Answered by fallback B";
        }),
      });

      const p1 = await admitInbound(server, bridge, {
        phone: "5511933000001",
        id: `fb-ok-${world.tag}`,
        body: "Fallback please",
      });
      await server.deps.db
        .update(deskTurns)
        .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(deskTurns.id, p1.turn.id));
      await processDueDeskTurns(server.deps, { conversationId: p1.conv.id });
      await settle(server);

      expect((await world.outbound(p1.conv.id)).map((m) => m.body)).toEqual(["Answered by fallback B"]);
      const [attempt] = await server.deps.db
        .select()
        .from(deskTurnAttempts)
        .where(eq(deskTurnAttempts.turnId, p1.turn.id));
      expect(attempt?.credentialId).toBe(credB);
      expect(attempt?.status).toBe("ok");

      expect((await healthRow(server, world.workspaceId, `cred:${credA}`))?.state).toBe("open");
      const primaryIncidents = await server.deps.db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.workspaceId, world.workspaceId),
            eq(notifications.kind, "desk_provider_incident"),
            sql`${notifications.source}->>'credentialKey' = ${`cred:${credA}`}`,
          ),
        );
      expect(primaryIncidents).toHaveLength(1);

      failB = true;
      const p2 = await admitInbound(server, bridge, {
        phone: "5511933000002",
        id: `fb-both-${world.tag}`,
        body: "Both down",
      });
      await server.deps.db
        .update(deskTurns)
        .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(deskTurns.id, p2.turn.id));
      await processDueDeskTurns(server.deps, { conversationId: p2.conv.id });
      await settle(server);

      const [t2] = await server.deps.db.select().from(deskTurns).where(eq(deskTurns.id, p2.turn.id));
      expect(t2?.status).toBe("waiting_provider");
      expect(t2?.outcomeKind).toBeNull();
      expect((await healthRow(server, world.workspaceId, `cred:${credB}`))?.state).toBe("open");
      expect(await world.outbound(p2.conv.id)).toHaveLength(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "post-outage expired deadline: validates bounds, coalesces recent waits, escalates expired unanswered, and cancels human-handled",
    async () => {
      const world = await deskWorld(server, model, { debounceMs: 0 });
      const lead = await memberOf(server, world.workspaceId, "Lead", `dl-lead-${world.tag}@health.test`);
      await server.deps.db.insert(sectorMembers).values({
        workspaceId: world.workspaceId,
        sectorId: world.sectorId,
        userId: lead.user.id,
        role: "lead",
      });
      expect((await world.patch({ deskConfig: { debounceMs: 0, autoReplyDeadlineMinutes: 0 } })).status).toBe(
        400,
      );
      expect(
        (await world.patch({ deskConfig: { debounceMs: 0, autoReplyDeadlineMinutes: 1441 } })).status,
      ).toBe(400);
      expect(
        resolveDeskAutoReplyDeadlineMs(
          { platform: "whatsapp", deskConfig: { autoReplyDeadlineMinutes: 5000 } },
          30 * 60_000,
        ),
      ).toBe(1_440 * 60_000);

      expect(
        (
          await world.patch({
            audienceMode: "open",
            deskConfig: { debounceMs: 0, autoReplyDeadlineMinutes: 15 },
          })
        ).status,
      ).toBe(200);
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("bridge missing");

      const credId = await createAndGrantCredential(server, world.admin, world.workspaceId, world.sectorId, {
        label: "Deadline Cred",
        apiKey: "sk-ant-deadline-key-0001",
      });
      await setSectorCredential(server, world.sectorId, credId);

      let outage = true;
      const seenBatches: string[] = [];
      bindDeskRuntime(server.deps, {
        model: scriptedPort(({ req }) => {
          if (outage) throw new ModelError("auth", "401 Outage", undefined, undefined, 401);
          const body = textOf(req);
          seenBatches.push(body);
          if (body.includes("Recent part 1") && body.includes("Recent part 2")) return "Coalesced reply";
          return "Zombie reply";
        }),
      });

      const baseNow = server.deps.now().getTime();
      const conv1a = await admitInbound(server, bridge, {
        phone: "5511944000001",
        id: `dl-c1-a-${world.tag}`,
        body: "Recent part 1",
        now: new Date(baseNow - 2 * 60_000),
      });
      const deltaMs = conv1a.turn.autoReplyDeadlineAt.getTime() - conv1a.turn.createdAt.getTime();
      expect(deltaMs).toBeGreaterThan(10 * 60_000);
      expect(deltaMs).toBeLessThanOrEqual(16 * 60_000);

      await server.deps.db
        .update(deskTurns)
        .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(deskTurns.id, conv1a.turn.id));
      await processDueDeskTurns(server.deps, { conversationId: conv1a.conv.id });
      await settle(server);
      expect(
        (await server.deps.db.select().from(deskTurns).where(eq(deskTurns.id, conv1a.turn.id)))[0]?.status,
      ).toBe("waiting_provider");

      await admitInbound(server, bridge, {
        phone: "5511944000001",
        id: `dl-c1-b-${world.tag}`,
        body: "Recent part 2",
        now: new Date(baseNow - 60_000),
      });
      const conv1Turns = await server.deps.db
        .select()
        .from(deskTurns)
        .where(eq(deskTurns.conversationId, conv1a.conv.id));
      expect(conv1Turns).toHaveLength(1);
      expect([conv1Turns[0]?.firstInboundSeq, conv1Turns[0]?.wantedSeq, conv1Turns[0]?.status]).toEqual([
        1,
        2,
        "waiting_provider",
      ]);

      const conv2 = await admitInbound(server, bridge, {
        phone: "5511944000002",
        id: `dl-c2-${world.tag}`,
        body: "Expired unanswered",
        now: new Date(baseNow - 60 * 60_000),
      });

      const conv3a = await admitInbound(server, bridge, {
        phone: "5511944000003",
        id: `dl-c3a-${world.tag}`,
        body: "Handled by pause",
        now: new Date(baseNow - 60 * 60_000),
      });
      await server.deps.db
        .update(convs)
        .set({ pauseReason: "human_reply" })
        .where(eq(convs.id, conv3a.conv.id));

      const conv3b = await admitInbound(server, bridge, {
        phone: "5511944000004",
        id: `dl-c3b-${world.tag}`,
        body: "Handled by outbound person",
        now: new Date(baseNow - 60 * 60_000),
      });
      await server.deps.db.insert(msgs).values({
        id: newId("ems"),
        workspaceId: world.workspaceId,
        conversationId: conv3b.conv.id,
        bridgeId: bridge.id,
        destinationEpoch: bridge.destinationEpoch,
        direction: "outbound",
        senderType: "person",
        senderId: lead.user.id,
        body: "I already answered",
        deliveryStatus: "sent",
        createdAt: new Date(baseNow - 50 * 60_000),
        updatedAt: new Date(baseNow - 50 * 60_000),
      });

      const conv4a = await admitInbound(server, bridge, {
        phone: "5511944000005",
        id: `dl-c4-a-${world.tag}`,
        body: "Old message",
        now: new Date(baseNow - 60 * 60_000),
      });
      await server.deps.db.insert(msgs).values({
        id: newId("ems"),
        workspaceId: world.workspaceId,
        conversationId: conv4a.conv.id,
        bridgeId: bridge.id,
        destinationEpoch: bridge.destinationEpoch,
        direction: "outbound",
        senderType: "person",
        senderId: lead.user.id,
        body: "Human reply at T=10",
        deliveryStatus: "sent",
        createdAt: new Date(baseNow - 50 * 60_000),
        updatedAt: new Date(baseNow - 50 * 60_000),
      });
      await admitInbound(server, bridge, {
        phone: "5511944000005",
        id: `dl-c4-b-${world.tag}`,
        body: "New unanswered message at T=12",
        now: new Date(baseNow - 48 * 60_000),
      });

      await server.deps.db
        .update(deskTurns)
        .set({
          status: "waiting_provider",
          autoReplyDeadlineAt: sql`clock_timestamp() - interval '1 second'`,
          availableAt: sql`clock_timestamp() + interval '10 minutes'`,
        })
        .where(
          sql`${deskTurns.conversationId} in (${conv2.conv.id}, ${conv3a.conv.id}, ${conv3b.conv.id}, ${conv4a.conv.id})`,
        );

      outage = false;
      await server.deps.db
        .update(deskCredentialHealth)
        .set({ cooldownUntil: sql`clock_timestamp() - interval '1 second'` })
        .where(
          and(
            eq(deskCredentialHealth.workspaceId, world.workspaceId),
            eq(deskCredentialHealth.credentialKey, `cred:${credId}`),
          ),
        );
      await server.deps.db
        .update(deskTurns)
        .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(deskTurns.id, conv1a.turn.id));

      await processDueDeskTurns(server.deps, { conversationId: conv1a.conv.id });
      await processDueDeskTurns(server.deps, { conversationId: conv2.conv.id });
      await processDueDeskTurns(server.deps, { conversationId: conv3a.conv.id });
      await processDueDeskTurns(server.deps, { conversationId: conv3b.conv.id });
      await processDueDeskTurns(server.deps, { conversationId: conv4a.conv.id });
      await settle(server);

      expect((await world.outbound(conv1a.conv.id)).map((m) => m.body)).toEqual(["Coalesced reply"]);
      expect(await world.outbound(conv2.conv.id)).toHaveLength(0);
      expect(await world.outbound(conv3a.conv.id)).toHaveLength(0);
      expect((await world.outbound(conv3b.conv.id)).filter((m) => m.senderType === "agent")).toHaveLength(0);
      expect((await world.outbound(conv4a.conv.id)).filter((m) => m.senderType === "agent")).toHaveLength(0);

      const [t2] = await server.deps.db.select().from(deskTurns).where(eq(deskTurns.id, conv2.turn.id));
      expect(t2?.status).toBe("escalated");
      expect(t2?.outcomeKind).toBe("deadline_expired");
      expect(t2?.lastErrorCode).toBe("auto_reply_deadline_exceeded");
      expect((await server.deps.db.select().from(convs).where(eq(convs.id, conv2.conv.id)))[0]?.status).toBe(
        "pending",
      );

      const [t3a] = await server.deps.db.select().from(deskTurns).where(eq(deskTurns.id, conv3a.turn.id));
      expect(t3a?.status).toBe("canceled");
      expect(t3a?.lastErrorCode).toBe("human_handled");

      const [t3b] = await server.deps.db.select().from(deskTurns).where(eq(deskTurns.id, conv3b.turn.id));
      expect(t3b?.status).toBe("canceled");
      expect(t3b?.lastErrorCode).toBe("human_handled");

      const [t4] = await server.deps.db.select().from(deskTurns).where(eq(deskTurns.id, conv4a.turn.id));
      expect(t4?.status).toBe("escalated");
      expect(t4?.outcomeKind).toBe("deadline_expired");
      expect(t4?.lastErrorCode).toBe("auto_reply_deadline_exceeded");

      const handoffEvents = await server.deps.db
        .select()
        .from(domainEvents)
        .where(
          and(
            eq(domainEvents.workspaceId, world.workspaceId),
            eq(domainEvents.type, "desk.handoff_requested"),
          ),
        )
        .orderBy(asc(domainEvents.occurredAt));
      expect(handoffEvents.map((e) => e.subjectId).sort()).toEqual([conv2.conv.id, conv4a.conv.id].sort());

      const sub = deskOutcomes(server.deps, noopLauncher);
      for (const ev of handoffEvents) await sub.handle(toBusEvent(ev));

      const leadHandoffs = await server.deps.db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.workspaceId, world.workspaceId),
            eq(notifications.userId, lead.user.id),
            eq(notifications.kind, "desk_handoff"),
          ),
        );
      expect(leadHandoffs.map((n) => n.source.conversationId).sort()).toEqual(
        [conv2.conv.id, conv4a.conv.id].sort(),
      );
      expect(seenBatches).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "notification ACL hides desk_provider_incident and desk_provider_recovered when admin is demoted or lead is removed",
    async () => {
      const world = await deskWorld(server, model, { debounceMs: 0 });
      const wsAdmin = await memberOf(
        server,
        world.workspaceId,
        "Admin ACL",
        `acl-adm-${world.tag}@health.test`,
        "admin",
      );
      const lead = await memberOf(server, world.workspaceId, "Lead ACL", `acl-lead-${world.tag}@health.test`);
      await server.deps.db.insert(sectorMembers).values({
        workspaceId: world.workspaceId,
        sectorId: world.sectorId,
        userId: lead.user.id,
        role: "lead",
      });
      const key1 = `cred:acl-1-${world.tag}`;
      const inc1 = await recordCredentialFailure(server.deps.db, {
        workspaceId: world.workspaceId,
        credentialKey: key1,
        credentialId: null,
        credentialFingerprint: "fp-acl-1",
        errorCode: "auth",
        errorStatus: 401,
        immediateOpen: true,
        probeToken: null,
      });
      if (!inc1.incidentId) throw new Error("expected inc1");
      await emitCredentialIncidentAlertOnce(server.deps, {
        workspaceId: world.workspaceId,
        credentialKey: key1,
        incidentId: inc1.incidentId,
        label: "ACL Incident Key",
        sectorId: world.sectorId,
        errorCode: "auth",
        errorStatus: 401,
      });

      const key2 = `cred:acl-2-${world.tag}`;
      const inc2 = await recordCredentialFailure(server.deps.db, {
        workspaceId: world.workspaceId,
        credentialKey: key2,
        credentialId: null,
        credentialFingerprint: "fp-acl-2",
        errorCode: "auth",
        errorStatus: 401,
        immediateOpen: true,
        probeToken: null,
      });
      if (!inc2.incidentId) throw new Error("expected inc2");
      await emitCredentialRecoveredAlert(server.deps, {
        workspaceId: world.workspaceId,
        credentialKey: key2,
        incidentId: inc2.incidentId,
        label: "ACL Recovered Key",
        sectorId: world.sectorId,
      });

      const listKinds = async (userId: string) =>
        (
          await listNotifications(server.deps.db, {
            workspaceId: world.workspaceId,
            userId,
            filter: "all",
            limit: 50,
            now: server.deps.now(),
          })
        ).items
          .map((item) => item.kind)
          .sort();

      expect(await listKinds(wsAdmin.user.id)).toEqual(["desk_provider_incident", "desk_provider_recovered"]);
      expect(await listKinds(lead.user.id)).toEqual(["desk_provider_incident", "desk_provider_recovered"]);

      await server.deps.db
        .update(members)
        .set({ role: "member" })
        .where(and(eq(members.workspaceId, world.workspaceId), eq(members.userId, wsAdmin.user.id)));
      await server.deps.db
        .delete(sectorMembers)
        .where(
          and(
            eq(sectorMembers.workspaceId, world.workspaceId),
            eq(sectorMembers.sectorId, world.sectorId),
            eq(sectorMembers.userId, lead.user.id),
          ),
        );

      expect(await listKinds(wsAdmin.user.id)).toEqual([]);
      expect(await listKinds(lead.user.id)).toEqual([]);
      expect(await listKinds(world.admin.user.id)).toEqual([
        "desk_provider_incident",
        "desk_provider_recovered",
      ]);

      const wsPadded = await memberOf(
        server,
        world.workspaceId,
        "Lead Padded",
        `acl-pad-${world.tag}@health.test`,
      );
      await server.deps.db.insert(sectorMembers).values({
        workspaceId: world.workspaceId,
        sectorId: world.sectorId,
        userId: wsPadded.user.id,
        role: "lead",
      });
      await server.deps.db.insert(notifications).values({
        id: newId("ntf"),
        workspaceId: world.workspaceId,
        userId: wsPadded.user.id,
        kind: "desk_provider_incident",
        reason: "desk_provider_incident",
        groupKey: `desk_provider_incident:cred:pad-${world.tag}`,
        tab: "action_needed",
        waiting: true,
        critical: true,
        source: {
          credentialKey: `cred:pad-${world.tag}`,
          sectorId: ` ${world.sectorId} `,
          label: "Padded",
        },
        latest: { title: "Padded", text: "auth" },
        actors: [],
      });
      const paddedListed = await listNotifications(server.deps.db, {
        workspaceId: world.workspaceId,
        userId: wsPadded.user.id,
        filter: "all",
        limit: 50,
        now: server.deps.now(),
      });
      expect(paddedListed.items).toHaveLength(0);
      expect(
        await seesNotificationSource(server.deps.db, {
          workspaceId: world.workspaceId,
          userId: wsPadded.user.id,
          kind: "desk_provider_incident",
          source: { sectorId: ` ${world.sectorId} ` },
        }),
      ).toEqual({ ok: false, reason: "desk_access" });
    },
    SERVER_TEST_MS,
  );

  test(
    "HTTP DELETE revoking or purging workspace primary credential and dangling primaryCredentialId never hit platform key until PATCH /settings",
    async () => {
      const platformCalls: string[] = [];
      const realFetch = globalThis.fetch;
      const platformServer = await startTestServer({
        realModels: true,
        fetchExternal: Object.assign(
          async (input: string | URL | Request, init?: RequestInit) => {
            const url =
              typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            if (
              url.includes("anthropic") ||
              new Headers(init?.headers).get("x-api-key") === "sk-ant-plat-b1"
            ) {
              platformCalls.push(url);
            }
            return Response.json({ ok: true });
          },
          { preconnect: () => {} },
        ),
        env: {
          MODEL_PROVIDER: "anthropic",
          ANTHROPIC_API_KEY: "sk-ant-plat-b1",
          ALLOW_PRIVATE_NETWORKS: "true",
          ALLOW_PLAINTEXT_INTEGRATIONS: "true",
        },
      });
      globalThis.fetch = Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (url.startsWith(platformServer.url)) return realFetch(input, init);
          if (url.includes("anthropic.com")) {
            platformCalls.push(url);
            return Response.json({ error: { message: "must not call" } }, { status: 401 });
          }
          return realFetch(input, init);
        },
        { preconnect: () => {} },
      );

      try {
        for (const purge of [false, true]) {
          const world = await deskWorld(platformServer, model, { debounceMs: 0 });
          expect((await world.patch({ audienceMode: "open" })).status).toBe(200);
          const credId = await createAndGrantCredential(
            platformServer,
            world.admin,
            world.workspaceId,
            world.sectorId,
            { label: `Primary ${purge ? "Purge" : "Soft"}`, apiKey: `sk-ant-b1-${purge}`, grant: false },
          );
          expect(
            (await call(world.admin, "PATCH", `${world.w}/settings`, { primaryCredentialId: credId })).status,
          ).toBe(200);

          const del = await call(
            world.admin,
            "DELETE",
            `${world.w}/credentials/${credId}${purge ? "?purge=true" : ""}`,
          );
          expect(del.status).toBe(204);
          await settle(platformServer);

          expect(
            await platformServer.deps.runtime.providerForSector(
              world.workspaceId,
              world.sectorId,
              "claude-haiku-5-5",
            ),
          ).toEqual({ error: "no_credential" });
          const bridge = await world.bridgeRow();
          if (!bridge) throw new Error("bridge missing");
          const p = await admitInbound(platformServer, bridge, {
            phone: `55119880000${purge ? "2" : "1"}`,
            id: `b1-${purge}-${world.tag}`,
            body: "No platform fallback",
          });
          await platformServer.deps.db
            .update(deskTurns)
            .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
            .where(eq(deskTurns.id, p.turn.id));
          await processDueDeskTurns(platformServer.deps, { conversationId: p.conv.id });
          await settle(platformServer);

          expect(platformCalls).toHaveLength(0);
          expect(
            (await platformServer.deps.db.select().from(deskTurns).where(eq(deskTurns.id, p.turn.id)))[0]
              ?.status,
          ).toBe("waiting_provider");
          const openPrimary = await healthRow(
            platformServer,
            world.workspaceId,
            WORKSPACE_PRIMARY_CREDENTIAL_KEY,
          );
          expect(openPrimary?.state).toBe("open");
          expect(openPrimary?.lastErrorCode).toBe("no_credential");
          const alerts = await platformServer.deps.db
            .select()
            .from(notifications)
            .where(
              and(
                eq(notifications.workspaceId, world.workspaceId),
                eq(notifications.kind, "desk_provider_incident"),
              ),
            );
          expect(alerts.length).toBeGreaterThanOrEqual(1);

          expect(
            (await call(world.admin, "PATCH", `${world.w}/settings`, { primaryCredentialId: null })).status,
          ).toBe(200);
          const cleared = await healthRow(
            platformServer,
            world.workspaceId,
            WORKSPACE_PRIMARY_CREDENTIAL_KEY,
          );
          expect(cleared?.state).toBe("healthy");
          const closedAlerts = await platformServer.deps.db
            .select()
            .from(notifications)
            .where(
              and(
                eq(notifications.workspaceId, world.workspaceId),
                eq(notifications.kind, "desk_provider_incident"),
              ),
            );
          expect(closedAlerts.length).toBeGreaterThanOrEqual(1);
          expect(closedAlerts.every((n) => n.doneAt !== null)).toBe(true);
          const recoveryEvents = await platformServer.deps.db
            .select()
            .from(domainEvents)
            .where(
              and(
                eq(domainEvents.workspaceId, world.workspaceId),
                eq(domainEvents.subjectKind, "desk_credential"),
                eq(domainEvents.subjectId, WORKSPACE_PRIMARY_CREDENTIAL_KEY),
                eq(domainEvents.type, DESK_PROVIDER_RECOVERED),
              ),
            );
          expect(recoveryEvents.length).toBeGreaterThanOrEqual(1);
          const afterOptIn = await platformServer.deps.runtime.providerForSector(
            world.workspaceId,
            world.sectorId,
            "claude-haiku-5-5",
          );
          expect("error" in afterOptIn).toBe(false);
        }

        const worldDangling = await deskWorld(platformServer, model, { debounceMs: 0 });
        await platformServer.deps.db
          .update(workspaces)
          .set({ primaryCredentialId: "crd_missing_dangling" })
          .where(eq(workspaces.id, worldDangling.workspaceId));
        expect(
          await platformServer.deps.runtime.providerForSector(
            worldDangling.workspaceId,
            worldDangling.sectorId,
            "claude-haiku-5-5",
          ),
        ).toEqual({ error: "no_credential" });
        expect(platformCalls).toHaveLength(0);
      } finally {
        globalThis.fetch = realFetch;
        await platformServer.stop();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "stale probe fencing prevents reopening recovered circuit, displacing active probe, or clearing failures",
    async () => {
      configureDeskCredentialHealthForTest({
        failureThreshold: 3,
        authCooldownMs: 60_000,
        providerCooldownMs: 30_000,
        probeLeaseMs: 30_000,
      });
      const world = await deskWorld(server, model, { debounceMs: 0 });
      const credId = await createAndGrantCredential(server, world.admin, world.workspaceId, world.sectorId, {
        label: "Fence Key",
        apiKey: "sk-ant-fence-001",
      });
      const row = await credentialRow(server, credId);
      const credentialKey = `cred:${credId}`;
      const identity = {
        workspaceId: world.workspaceId,
        credentialKey,
        credentialId: credId,
        credentialFingerprint: computeCredentialFingerprint({ kind: "credential", row }),
      };

      await recordCredentialFailure(server.deps.db, {
        ...identity,
        errorCode: "auth",
        errorStatus: 401,
        immediateOpen: true,
        probeToken: null,
      });
      await server.deps.db
        .update(deskCredentialHealth)
        .set({ cooldownUntil: sql`clock_timestamp() - interval '1 second'` })
        .where(
          and(
            eq(deskCredentialHealth.workspaceId, world.workspaceId),
            eq(deskCredentialHealth.credentialKey, credentialKey),
          ),
        );
      const probeA = await acquireCredentialExecution(server.deps.db, identity);
      if (probeA.kind !== "proceed" || probeA.mode !== "half_open_probe") throw new Error("expected probeA");

      const tokenlessDuringProbe = await recordCredentialFailure(server.deps.db, {
        ...identity,
        errorCode: "overloaded",
        errorStatus: 503,
        immediateOpen: false,
        probeToken: null,
      });
      expect(tokenlessDuringProbe.shouldNotifyIncident).toBe(false);
      const intact = await healthRow(server, world.workspaceId, credentialKey);
      expect(intact?.state).toBe("half_open");
      expect(intact?.probeToken).toBe(probeA.probeToken);

      await server.deps.db
        .update(deskCredentialHealth)
        .set({ probeLeaseUntil: sql`clock_timestamp() - interval '1 second'` })
        .where(
          and(
            eq(deskCredentialHealth.workspaceId, world.workspaceId),
            eq(deskCredentialHealth.credentialKey, credentialKey),
          ),
        );
      const probeB = await acquireCredentialExecution(server.deps.db, identity);
      if (probeB.kind !== "proceed" || probeB.mode !== "half_open_probe") throw new Error("expected probeB");

      expect(
        await recordCredentialSuccess(server.deps.db, { ...identity, probeToken: probeB.probeToken }),
      ).toMatchObject({ recovered: true });
      expect((await healthRow(server, world.workspaceId, credentialKey))?.state).toBe("healthy");

      const staleFailAfterRecovery = await recordCredentialFailure(server.deps.db, {
        ...identity,
        errorCode: "auth",
        errorStatus: 401,
        immediateOpen: true,
        probeToken: probeA.probeToken,
      });
      expect(staleFailAfterRecovery).toEqual({
        opened: false,
        shouldNotifyIncident: false,
        incidentEventQueued: false,
        incidentId: null,
        retryAfterMs: 0,
      });
      expect((await healthRow(server, world.workspaceId, credentialKey))?.state).toBe("healthy");

      await recordCredentialFailure(server.deps.db, {
        ...identity,
        errorCode: "overloaded",
        errorStatus: 503,
        immediateOpen: false,
        probeToken: null,
      });
      expect((await healthRow(server, world.workspaceId, credentialKey))?.consecutiveFailures).toBe(1);
      expect(
        await recordCredentialSuccess(server.deps.db, { ...identity, probeToken: probeA.probeToken }),
      ).toEqual({ recovered: false, incidentId: null });
      expect((await healthRow(server, world.workspaceId, credentialKey))?.consecutiveFailures).toBe(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "human reply pauses under pauseOnHumanReply=true, expired turns cancel as human_handled under pauseOnHumanReply=false, non-expired follow-ups spawn, and resolution cancels active and racing turns",
    async () => {
      const world = await deskWorld(server, model, { debounceMs: 0 });
      expect(
        (
          await world.patch({
            audienceMode: "open",
            deskConfig: { debounceMs: 0, openPolicy: { pauseOnHumanReply: true } },
          })
        ).status,
      ).toBe(200);
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("bridge missing");
      const credId = await createAndGrantCredential(server, world.admin, world.workspaceId, world.sectorId, {
        label: "Cancel Key",
        apiKey: "sk-ant-cancel-001",
      });
      await setSectorCredential(server, world.sectorId, credId);

      let llmCalls = 0;
      let outage = true;
      bindDeskRuntime(server.deps, {
        model: scriptedPort(() => {
          if (outage) throw new ModelError("auth", "401 Outage", undefined, undefined, 401);
          llmCalls++;
          return "AI reply";
        }),
      });

      const pPause = await admitInbound(server, bridge, {
        phone: "5511977000000",
        id: `hr-pause-${world.tag}`,
        body: "Waiting while outage",
      });
      await server.deps.db
        .update(deskTurns)
        .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(deskTurns.id, pPause.turn.id));
      await processDueDeskTurns(server.deps, { conversationId: pPause.conv.id });
      await settle(server);
      expect(
        (await server.deps.db.select().from(deskTurns).where(eq(deskTurns.id, pPause.turn.id)))[0]?.status,
      ).toBe("waiting_provider");

      expect(
        (
          await call(world.admin, "POST", `${world.w}/desk/conversations/${pPause.conv.id}/messages`, {
            direction: "outbound",
            body: "Human took over",
          })
        ).status,
      ).toBe(201);
      const [tPause] = await server.deps.db.select().from(deskTurns).where(eq(deskTurns.id, pPause.turn.id));
      expect(tPause?.status).toBe("canceled");
      expect((await world.outbound(pPause.conv.id)).filter((m) => m.senderType === "agent")).toHaveLength(0);

      expect(
        (
          await world.patch({
            audienceMode: "open",
            deskConfig: { debounceMs: 0, openPolicy: { pauseOnHumanReply: false } },
          })
        ).status,
      ).toBe(200);
      const freshBridge = await world.bridgeRow();
      if (!freshBridge) throw new Error("bridge missing");

      const p1 = await admitInbound(server, freshBridge, {
        phone: "5511977000001",
        id: `hr-no-pause-exp-${world.tag}`,
        body: "Expired after human reply",
      });
      await server.deps.db
        .update(deskTurns)
        .set({
          availableAt: sql`clock_timestamp() - interval '1 second'`,
          autoReplyDeadlineAt: sql`clock_timestamp() - interval '1 second'`,
        })
        .where(eq(deskTurns.id, p1.turn.id));
      await server.deps.db.insert(msgs).values({
        id: newId("ems"),
        workspaceId: world.workspaceId,
        conversationId: p1.conv.id,
        bridgeId: freshBridge.id,
        destinationEpoch: freshBridge.destinationEpoch,
        direction: "outbound",
        senderType: "person",
        senderId: world.admin.user.id,
        body: "Human already replied",
        deliveryStatus: "sent",
        createdAt: new Date(Date.now() + 1_000),
        updatedAt: new Date(Date.now() + 1_000),
      });
      outage = false;
      await server.deps.db
        .update(deskCredentialHealth)
        .set({ cooldownUntil: sql`clock_timestamp() - interval '1 second'` })
        .where(
          and(
            eq(deskCredentialHealth.workspaceId, world.workspaceId),
            eq(deskCredentialHealth.credentialKey, `cred:${credId}`),
          ),
        );
      await processDueDeskTurns(server.deps, { conversationId: p1.conv.id });
      await settle(server);

      expect(llmCalls).toBe(0);
      expect((await world.outbound(p1.conv.id)).filter((m) => m.senderType === "agent")).toHaveLength(0);
      const [t1] = await server.deps.db.select().from(deskTurns).where(eq(deskTurns.id, p1.turn.id));
      expect(t1?.status).toBe("canceled");
      expect(t1?.lastErrorCode).toBe("human_handled");
      expect(
        await server.deps.db
          .select()
          .from(domainEvents)
          .where(
            and(
              eq(domainEvents.workspaceId, world.workspaceId),
              eq(domainEvents.subjectId, p1.conv.id),
              eq(domainEvents.type, "desk.handoff_requested"),
            ),
          ),
      ).toHaveLength(0);

      const pFollow = await admitInbound(server, freshBridge, {
        phone: "5511977000004",
        id: `hr-follow-1-${world.tag}`,
        body: "First inbound",
      });
      await server.deps.db
        .update(deskTurns)
        .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(deskTurns.id, pFollow.turn.id));
      const claimedFollow = await claimNextDeskTurn(server.deps.db, { turnId: pFollow.turn.id });
      if (!claimedFollow?.claimToken) throw new Error("expected claimed follow-up turn");
      await server.deps.db.insert(msgs).values({
        id: newId("ems"),
        workspaceId: world.workspaceId,
        conversationId: pFollow.conv.id,
        bridgeId: freshBridge.id,
        destinationEpoch: freshBridge.destinationEpoch,
        direction: "outbound",
        senderType: "person",
        senderId: world.admin.user.id,
        body: "Human note while turn ran",
        deliveryStatus: "sent",
        createdAt: new Date(Date.now() + 500),
        updatedAt: new Date(Date.now() + 500),
      });
      const [inbound2] = await server.deps.db
        .insert(msgs)
        .values({
          id: newId("ems"),
          workspaceId: world.workspaceId,
          conversationId: pFollow.conv.id,
          bridgeId: freshBridge.id,
          destinationEpoch: freshBridge.destinationEpoch,
          direction: "inbound",
          senderType: "contact",
          admissionStatus: "eligible",
          deliveryStatus: "received",
          inboundSeq: 2,
          body: "Second inbound",
          createdAt: new Date(Date.now() + 1_000),
          updatedAt: new Date(Date.now() + 1_000),
        })
        .returning();
      if (!inbound2) throw new Error("expected inbound2");
      await server.deps.db
        .update(deskTurns)
        .set({ wantedSeq: 2, maxWaitAt: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(deskTurns.id, claimedFollow.id));
      const savedFollow = await saveDeskOutcome(server.deps, {
        snap: {
          workspaceId: world.workspaceId,
          bridgeId: freshBridge.id,
          version: freshBridge.version,
          epoch: freshBridge.destinationEpoch,
          sectorId: world.sectorId,
          conversationId: pFollow.conv.id,
        },
        out: { target: "5511977000004", isGroup: false, sectorName: "Desk" },
        batch: [{ id: pFollow.msg.id, createdAt: pFollow.msg.createdAt, senderId: pFollow.msg.senderId }],
        result: { outcome: { kind: "replied", text: "Answer to first" }, leadFields: {} },
        processIds: new Map(),
        turn: {
          turnId: claimedFollow.id,
          claimToken: claimedFollow.claimToken,
          claimedSeq: 1,
          automationGeneration: claimedFollow.automationGeneration,
          quietMs: 0,
        },
      });
      expect(savedFollow.kind).toBe("saved");
      if (savedFollow.kind === "saved") {
        expect(savedFollow.followUpTurnId).toBeTruthy();
        const [fu] = await server.deps.db
          .select()
          .from(deskTurns)
          .where(eq(deskTurns.id, savedFollow.followUpTurnId ?? ""));
        expect(fu?.firstInboundSeq).toBe(2);
        expect(fu?.wantedSeq).toBe(2);
      }

      const p2 = await admitInbound(server, freshBridge, {
        phone: "5511977000002",
        id: `res-turn-${world.tag}`,
        body: "Resolve cancels active turn",
      });
      const resolved = await updateDeskConversationWithProvenance(
        server.deps,
        { workspaceId: world.workspaceId, userId: world.admin.user.id, role: "owner", handle: "owner" },
        p2.conv.id,
        { status: "resolved" },
      );
      expect(resolved.canceledTurns).toBe(true);
      const [t2] = await server.deps.db.select().from(deskTurns).where(eq(deskTurns.id, p2.turn.id));
      expect(t2?.status).toBe("canceled");
      expect(t2?.lastErrorCode).toBe("conversation_resolved");

      const p3 = await admitInbound(server, freshBridge, {
        phone: "5511977000003",
        id: `res-race-${world.tag}`,
        body: "Claimed before resolve",
      });
      await server.deps.db
        .update(deskTurns)
        .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(deskTurns.id, p3.turn.id));
      const claimed = await claimNextDeskTurn(server.deps.db, { turnId: p3.turn.id });
      if (!claimed?.claimToken) throw new Error("expected claimed turn");
      await server.deps.db.update(convs).set({ status: "resolved" }).where(eq(convs.id, p3.conv.id));
      const esc = await escalateClaimedDeskTurn(server.deps.db, {
        turn: claimed,
        claimToken: claimed.claimToken,
        reason: "auto_reply_deadline",
        summary: "expired",
        errorCode: "auto_reply_deadline_exceeded",
        messageIds: [p3.msg.id],
      });
      expect(esc).toEqual({ kind: "canceled" });
      expect((await server.deps.db.select().from(convs).where(eq(convs.id, p3.conv.id)))[0]?.status).toBe(
        "resolved",
      );
      expect(
        await server.deps.db
          .select()
          .from(domainEvents)
          .where(
            and(
              eq(domainEvents.workspaceId, world.workspaceId),
              eq(domainEvents.subjectId, p3.conv.id),
              eq(domainEvents.type, "desk.handoff_requested"),
            ),
          ),
      ).toHaveLength(0);

      const savedFenced = await saveDeskOutcome(server.deps, {
        snap: {
          workspaceId: world.workspaceId,
          bridgeId: freshBridge.id,
          version: freshBridge.version,
          epoch: freshBridge.destinationEpoch,
          sectorId: world.sectorId,
          conversationId: p3.conv.id,
        },
        out: { target: "5511977000003", isGroup: false, sectorName: "Desk" },
        batch: [{ id: p3.msg.id, createdAt: p3.msg.createdAt, senderId: p3.msg.senderId }],
        result: { outcome: { kind: "replied", text: "Late reply" }, leadFields: {} },
        processIds: new Map(),
      });
      expect(savedFenced).toEqual({ kind: "fenced", reason: "turn_canceled" });
    },
    SERVER_TEST_MS,
  );

  test(
    "revoking an open credential never resets health or wakes waiters, wakes are scoped, and recovery closes only matching incident",
    async () => {
      const world = await deskWorld(server, model, { debounceMs: 0 });
      expect((await world.patch({ audienceMode: "open" })).status).toBe(200);
      const bridgeA = await world.bridgeRow();
      if (!bridgeA) throw new Error("bridgeA missing");
      const credA = await createAndGrantCredential(server, world.admin, world.workspaceId, world.sectorId, {
        label: "Cred A",
        apiKey: "sk-ant-s1-cred-a",
      });
      await setSectorCredential(server, world.sectorId, credA);
      const rowA = await credentialRow(server, credA);
      const fpA = computeCredentialFingerprint({ kind: "credential", row: rowA });
      const keyA = `cred:${credA}`;
      const incA1 = await recordCredentialFailure(server.deps.db, {
        workspaceId: world.workspaceId,
        credentialKey: keyA,
        credentialId: credA,
        credentialFingerprint: fpA,
        errorCode: "auth",
        errorStatus: 401,
        immediateOpen: true,
        probeToken: null,
      });
      if (!incA1.incidentId) throw new Error("expected incA1");
      await emitCredentialIncidentAlertOnce(server.deps, {
        workspaceId: world.workspaceId,
        credentialKey: keyA,
        credentialId: credA,
        incidentId: incA1.incidentId,
        label: "Cred A",
        sectorId: world.sectorId,
        errorCode: "auth",
        errorStatus: 401,
      });

      const waitingA = await admitInbound(server, bridgeA, {
        phone: "5511966000001",
        id: `s1-a-${world.tag}`,
        body: "Wait A",
      });
      await server.deps.db
        .update(deskTurns)
        .set({
          status: "waiting_provider",
          availableAt: sql`clock_timestamp() + interval '10 minutes'`,
        })
        .where(eq(deskTurns.id, waitingA.turn.id));

      await server.deps.db
        .update(credentials)
        .set({ revokedAt: server.deps.now() })
        .where(eq(credentials.id, credA));
      const acqRevoked = await acquireCredentialExecution(server.deps.db, {
        workspaceId: world.workspaceId,
        credentialKey: keyA,
        credentialId: credA,
        credentialFingerprint: fpA,
      });
      expect(acqRevoked.kind).toBe("blocked");
      expect((await healthRow(server, world.workspaceId, keyA))?.state).toBe("open");
      const [stillWaitingA] = await server.deps.db
        .select()
        .from(deskTurns)
        .where(eq(deskTurns.id, waitingA.turn.id));
      expect(stillWaitingA && stillWaitingA.availableAt.getTime() > Date.now() + 60_000).toBe(true);

      const sectorBId = newId("sec");
      await server.deps.db.insert(sectors).values({
        id: sectorBId,
        workspaceId: world.workspaceId,
        name: "Sector B",
        slug: `sec-b-${world.tag}`,
        executionProfile: {},
      });
      const credB = await createAndGrantCredential(server, world.admin, world.workspaceId, sectorBId, {
        label: "Cred B",
        apiKey: "sk-ant-s2-cred-b",
      });
      await setSectorCredential(server, sectorBId, credB);
      const waitingBId = newId("dtn");
      const convBId = newId("ecv");
      await server.deps.db.insert(convs).values({
        id: convBId,
        workspaceId: world.workspaceId,
        bridgeId: bridgeA.id,
        platform: bridgeA.platform,
        destinationEpoch: bridgeA.destinationEpoch,
        externalKey: `chat:b-${world.tag}`,
        contactHandle: "5511966000002",
        status: "open",
      });
      await server.deps.db.insert(deskTurns).values({
        id: waitingBId,
        workspaceId: world.workspaceId,
        sectorId: sectorBId,
        bridgeId: bridgeA.id,
        conversationId: convBId,
        destinationEpoch: bridgeA.destinationEpoch,
        bindingRevision: bridgeA.version,
        automationGeneration: 1,
        firstInboundSeq: 1,
        lastInboundSeq: 1,
        wantedSeq: 1,
        status: "waiting_provider",
        availableAt: sql`clock_timestamp() + interval '10 minutes'`,
        maxWaitAt: sql`clock_timestamp() + interval '11 minutes'`,
        autoReplyDeadlineAt: sql`clock_timestamp() + interval '30 minutes'`,
      });
      await server.deps.db.transaction((tx) =>
        wakeWaitingProviderTurnsInTx(tx as unknown as Db, world.workspaceId, keyA),
      );
      const [wokenA] = await server.deps.db
        .select()
        .from(deskTurns)
        .where(eq(deskTurns.id, waitingA.turn.id));
      const [untouchedB] = await server.deps.db.select().from(deskTurns).where(eq(deskTurns.id, waitingBId));
      expect(wokenA && wokenA.availableAt.getTime() <= Date.now() + 2_000).toBe(true);
      expect(untouchedB && untouchedB.availableAt.getTime() > Date.now() + 60_000).toBe(true);

      await server.deps.db
        .update(deskCredentialHealth)
        .set({
          state: "healthy",
          openedAt: null,
          cooldownUntil: null,
          incidentId: null,
          incidentNotifiedAt: null,
        })
        .where(
          and(
            eq(deskCredentialHealth.workspaceId, world.workspaceId),
            eq(deskCredentialHealth.credentialKey, keyA),
          ),
        );
      await server.deps.db
        .update(deskTurns)
        .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(deskTurns.id, waitingA.turn.id));
      const claimedA = await claimNextDeskTurn(server.deps.db, { turnId: waitingA.turn.id });
      if (!claimedA?.claimToken) throw new Error("expected claimedA");
      const wokenViaCallback: [string, number, boolean | undefined][] = [];
      await settleProviderBlockedTurn(server.deps, {
        turn: claimedA,
        claimToken: claimedA.claimToken,
        errorCode: "auth",
        retryAfterMs: 60_000,
        credentialId: credA,
        model: null,
        err: null,
        blockedKeys: [keyA],
        inboundIds: [waitingA.msg.id],
        latencyMs: 5,
        scheduleWake: (convId, delayMs, track) => wokenViaCallback.push([convId, delayMs, track]),
      });
      const [requeuedA] = await server.deps.db
        .select()
        .from(deskTurns)
        .where(eq(deskTurns.id, waitingA.turn.id));
      expect(requeuedA?.status).toBe("pending");
      expect(wokenViaCallback).toEqual([[waitingA.conv.id, 0, true]]);

      await emitCredentialRecoveredAlert(server.deps, {
        workspaceId: world.workspaceId,
        credentialKey: keyA,
        credentialId: credA,
        incidentId: incA1.incidentId,
        label: "Cred A",
        sectorId: world.sectorId,
      });
      const revokedRowA = await credentialRow(server, credA);
      const revokedFpA = computeCredentialFingerprint({ kind: "credential", row: revokedRowA });
      const incA2 = await recordCredentialFailure(server.deps.db, {
        workspaceId: world.workspaceId,
        credentialKey: keyA,
        credentialId: credA,
        credentialFingerprint: revokedFpA,
        errorCode: "auth",
        errorStatus: 401,
        immediateOpen: true,
        probeToken: null,
      });
      if (!incA2.incidentId) throw new Error("expected incA2");
      await emitCredentialIncidentAlertOnce(server.deps, {
        workspaceId: world.workspaceId,
        credentialKey: keyA,
        credentialId: credA,
        incidentId: incA2.incidentId,
        label: "Cred A",
        sectorId: world.sectorId,
        errorCode: "auth",
        errorStatus: 401,
      });
      await emitCredentialRecoveredAlert(server.deps, {
        workspaceId: world.workspaceId,
        credentialKey: keyA,
        credentialId: credA,
        incidentId: incA1.incidentId,
        label: "Cred A",
        sectorId: world.sectorId,
      });
      const activeInc2 = await server.deps.db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.workspaceId, world.workspaceId),
            eq(notifications.kind, "desk_provider_incident"),
            sql`${notifications.source}->>'incidentId' = ${incA2.incidentId}`,
          ),
        );
      expect(activeInc2.length).toBeGreaterThanOrEqual(1);
      expect(activeInc2.every((n) => n.doneAt === null)).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "rotation delivers both incident and recovery to affected sector lead via outbox, fallback merges telemetry and candidate id, and config parses env vars",
    async () => {
      const cfg = loadConfig({
        DESK_CREDENTIAL_FAILURE_THRESHOLD: "5",
        DESK_CREDENTIAL_AUTH_COOLDOWN_MS: "90000",
        DESK_CREDENTIAL_PROVIDER_COOLDOWN_MS: "45000",
        DESK_CREDENTIAL_PROBE_LEASE_MS: "15000",
      });
      expect(cfg.desk.credentialHealth).toEqual({
        failureThreshold: 5,
        authCooldownMs: 90_000,
        providerCooldownMs: 45_000,
        probeLeaseMs: 15_000,
      });

      const world = await deskWorld(server, model, { debounceMs: 0 });
      const lead = await memberOf(server, world.workspaceId, "Lead S7", `s7-lead-${world.tag}@health.test`);
      await server.deps.db.insert(sectorMembers).values({
        workspaceId: world.workspaceId,
        sectorId: world.sectorId,
        userId: lead.user.id,
        role: "lead",
      });
      const credA = await createAndGrantCredential(server, world.admin, world.workspaceId, world.sectorId, {
        label: "S7 Primary",
        apiKey: "sk-ant-s7-a",
      });
      const credB = await createAndGrantCredential(server, world.admin, world.workspaceId, world.sectorId, {
        label: "S7 Fallback",
        apiKey: "sk-ant-s7-b",
      });
      await setSectorCredential(server, world.sectorId, credA);
      expect(
        (
          await world.patch({
            audienceMode: "open",
            deskConfig: {
              debounceMs: 0,
              fallbackModels: [{ credentialId: credB, model: "claude-haiku-5-5" }],
            },
          })
        ).status,
      ).toBe(200);
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("bridge missing");

      bindDeskRuntime(server.deps, {
        model: {
          async resolve({ model, credentialId }) {
            const provider: ModelProvider = {
              kind: "anthropic",
              keySource: "workspace",
              stream() {
                const activeCred = credentialId ?? credA;
                const err = new ModelError(
                  "auth",
                  activeCred === credA ? "401 Primary" : "401 Fallback",
                  {
                    inputTokens: activeCred === credA ? 11 : 22,
                    cachedTokens: 0,
                    cacheWriteTokens: 0,
                    outputTokens: 5,
                  },
                  undefined,
                  401,
                );
                return {
                  [Symbol.asyncIterator]() {
                    return {
                      async next() {
                        throw err;
                      },
                    };
                  },
                };
              },
            };
            return { provider, model: model ?? "claude-haiku-5-5", test: true };
          },
        },
      });
      const p1 = await admitInbound(server, bridge, {
        phone: "5511955000001",
        id: `s9-${world.tag}`,
        body: "Both fail with usage",
      });
      await server.deps.db
        .update(deskTurns)
        .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(deskTurns.id, p1.turn.id));
      await processDueDeskTurns(server.deps, { conversationId: p1.conv.id });
      await settle(server);

      const [attempt] = await server.deps.db
        .select()
        .from(deskTurnAttempts)
        .where(eq(deskTurnAttempts.turnId, p1.turn.id));
      expect(attempt?.credentialId).toBe(credB);
      expect(attempt?.inputTokens).toBe(33);
      expect(attempt?.outputTokens).toBe(10);

      bindDeskRuntime(server.deps, {
        model: scriptedPort(() => "Recovered after rotation"),
      });
      const rotated = await call(world.admin, "POST", `${world.w}/credentials/${credA}/rotate`, {
        apiKey: "sk-ant-s7-a-rotated",
      });
      expect(rotated.status).toBe(200);
      await settle(server);

      const outboxEvents = await server.deps.db
        .select()
        .from(domainEvents)
        .where(
          and(
            eq(domainEvents.workspaceId, world.workspaceId),
            eq(domainEvents.subjectKind, "desk_credential"),
            eq(domainEvents.subjectId, `cred:${credA}`),
          ),
        );
      expect(outboxEvents.map((e) => e.type).sort()).toEqual([
        DESK_PROVIDER_INCIDENT,
        DESK_PROVIDER_RECOVERED,
      ]);
      const sub = deskOutcomes(server.deps, noopLauncher);
      for (const ev of outboxEvents) await sub.handle(toBusEvent(ev));

      const leadNotices = await server.deps.db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.workspaceId, world.workspaceId),
            eq(notifications.userId, lead.user.id),
            sql`${notifications.source}->>'credentialKey' = ${`cred:${credA}`}`,
          ),
        );
      expect(leadNotices.map((n) => n.kind).sort()).toEqual([
        "desk_provider_incident",
        "desk_provider_recovered",
      ]);

      const earlyTime = new Date("2026-01-01T00:00:00.000Z");
      const [secondMsg] = await server.deps.db
        .insert(msgs)
        .values({
          id: newId("ems"),
          workspaceId: world.workspaceId,
          conversationId: p1.conv.id,
          bridgeId: bridge.id,
          destinationEpoch: bridge.destinationEpoch,
          direction: "inbound",
          senderType: "contact",
          admissionStatus: "eligible",
          deliveryStatus: "received",
          inboundSeq: 2,
          body: "Follow up",
          createdAt: earlyTime,
          updatedAt: earlyTime,
        })
        .returning();
      if (!secondMsg) throw new Error("secondMsg missing");
      const followUp = await server.deps.db.transaction((tx) =>
        spawnFollowUpTurnInTx(
          tx as unknown as Db,
          { ...p1.turn, claimedSeq: 1, lastInboundSeq: 1, wantedSeq: 2 },
          0,
          1_000,
          15 * 60_000,
        ),
      );
      expect(followUp?.autoReplyDeadlineAt.toISOString()).toBe("2026-01-01T00:15:00.000Z");
    },
    SERVER_TEST_MS,
  );

  test(
    "in-flight half-open probe cannot recover a revoked credential via direct revoke or HTTP DELETE",
    async () => {
      configureDeskCredentialHealthForTest({
        failureThreshold: 3,
        authCooldownMs: 60_000,
        providerCooldownMs: 30_000,
        probeLeaseMs: 30_000,
      });
      const world = await deskWorld(server, model, { debounceMs: 0 });
      const credDirect = await createAndGrantCredential(
        server,
        world.admin,
        world.workspaceId,
        world.sectorId,
        { label: "Probe Revoke Direct", apiKey: "sk-ant-b2-direct" },
      );
      const rowDirect = await credentialRow(server, credDirect);
      const keyDirect = `cred:${credDirect}`;
      const fpDirect = computeCredentialFingerprint({ kind: "credential", row: rowDirect });
      const idDirect = {
        workspaceId: world.workspaceId,
        credentialKey: keyDirect,
        credentialId: credDirect,
        credentialFingerprint: fpDirect,
      };
      await recordCredentialFailure(server.deps.db, {
        ...idDirect,
        errorCode: "auth",
        errorStatus: 401,
        immediateOpen: true,
        probeToken: null,
      });
      await server.deps.db
        .update(deskCredentialHealth)
        .set({ cooldownUntil: sql`clock_timestamp() - interval '1 second'` })
        .where(
          and(
            eq(deskCredentialHealth.workspaceId, world.workspaceId),
            eq(deskCredentialHealth.credentialKey, keyDirect),
          ),
        );
      const probeDirect = await acquireCredentialExecution(server.deps.db, idDirect);
      if (probeDirect.kind !== "proceed" || !probeDirect.probeToken)
        throw new Error("expected half-open probe");
      await server.deps.db
        .update(credentials)
        .set({ revokedAt: new Date() })
        .where(eq(credentials.id, credDirect));
      const directSuccess = await recordCredentialSuccess(server.deps.db, {
        ...idDirect,
        probeToken: probeDirect.probeToken,
        config: server.deps.config,
      });
      expect(directSuccess).toEqual({ recovered: false, incidentId: null });
      const afterDirect = await healthRow(server, world.workspaceId, keyDirect);
      expect(afterDirect?.state).toBe("open");
      expect(afterDirect?.probeToken).toBeNull();
      expect(afterDirect?.lastErrorCode).toBe("no_credential");

      const credHttp = await createAndGrantCredential(
        server,
        world.admin,
        world.workspaceId,
        world.sectorId,
        { label: "Probe Revoke HTTP", apiKey: "sk-ant-b2-http" },
      );
      const rowHttp = await credentialRow(server, credHttp);
      const keyHttp = `cred:${credHttp}`;
      const fpHttp = computeCredentialFingerprint({ kind: "credential", row: rowHttp });
      const idHttp = {
        workspaceId: world.workspaceId,
        credentialKey: keyHttp,
        credentialId: credHttp,
        credentialFingerprint: fpHttp,
      };
      await recordCredentialFailure(server.deps.db, {
        ...idHttp,
        errorCode: "auth",
        errorStatus: 401,
        immediateOpen: true,
        probeToken: null,
      });
      await server.deps.db
        .update(deskCredentialHealth)
        .set({ cooldownUntil: sql`clock_timestamp() - interval '1 second'` })
        .where(
          and(
            eq(deskCredentialHealth.workspaceId, world.workspaceId),
            eq(deskCredentialHealth.credentialKey, keyHttp),
          ),
        );
      const probeHttp = await acquireCredentialExecution(server.deps.db, idHttp);
      if (probeHttp.kind !== "proceed" || !probeHttp.probeToken) throw new Error("expected half-open probe");
      expect((await call(world.admin, "DELETE", `${world.w}/credentials/${credHttp}`)).status).toBe(204);
      await settle(server);
      const afterDelete = await healthRow(server, world.workspaceId, keyHttp);
      expect(afterDelete?.state).toBe("open");
      expect(afterDelete?.probeToken).toBeNull();
      expect(afterDelete?.probeLeaseUntil).toBeNull();
      const httpSuccess = await recordCredentialSuccess(server.deps.db, {
        ...idHttp,
        probeToken: probeHttp.probeToken,
        config: server.deps.config,
      });
      expect(httpSuccess).toEqual({ recovered: false, incidentId: null });
      expect((await healthRow(server, world.workspaceId, keyHttp))?.state).toBe("open");
    },
    SERVER_TEST_MS,
  );

  test(
    "revoking a previously healthy credential opens an incident and stale incident notifications are fenced",
    async () => {
      const world = await deskWorld(server, model, { debounceMs: 0 });
      expect((await world.patch({ audienceMode: "open" })).status).toBe(200);
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("bridge missing");
      const credA = await createAndGrantCredential(server, world.admin, world.workspaceId, world.sectorId, {
        label: "Healthy Then Revoked",
        apiKey: "sk-ant-s1-a",
      });
      await setSectorCredential(server, world.sectorId, credA);
      const rowA = await credentialRow(server, credA);
      const keyA = `cred:${credA}`;
      const fpA = computeCredentialFingerprint({ kind: "credential", row: rowA });
      await server.deps.db.insert(deskCredentialHealth).values({
        id: newId("dch"),
        workspaceId: world.workspaceId,
        credentialKey: keyA,
        credentialId: credA,
        credentialFingerprint: fpA,
        state: "healthy",
      });

      const staleRes = await notifyDeskProviderIncident(server.deps, {
        workspaceId: world.workspaceId,
        credentialKey: keyA,
        credentialId: credA,
        incidentId: "dci_stale_healthy",
        label: "Healthy Then Revoked",
        sectorId: world.sectorId,
        errorCode: "auth",
        errorStatus: 401,
      });
      expect(staleRes).toEqual([]);

      expect((await call(world.admin, "DELETE", `${world.w}/credentials/${credA}`)).status).toBe(204);
      await settle(server);
      bindDeskRuntime(server.deps, {
        model: {
          async resolve({ workspaceId, model: modelId }) {
            const [cred] = await server.deps.db
              .select({ revokedAt: credentials.revokedAt })
              .from(credentials)
              .where(and(eq(credentials.workspaceId, workspaceId), eq(credentials.id, credA)));
            if (!cred || cred.revokedAt) return { error: "no_credential" };
            return { provider: model.provider, model: modelId ?? "claude-haiku-5-5", test: true };
          },
        },
      });
      const p1 = await admitInbound(server, bridge, {
        phone: "5511966000001",
        id: `s1-${world.tag}`,
        body: "Use revoked healthy credential",
      });
      await server.deps.db
        .update(deskTurns)
        .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(deskTurns.id, p1.turn.id));
      await processDueDeskTurns(server.deps, { conversationId: p1.conv.id });
      await settle(server);

      const opened = await healthRow(server, world.workspaceId, keyA);
      expect(opened?.state).toBe("open");
      expect(opened?.lastErrorCode).toBe("no_credential");
      expect(opened?.incidentId).not.toBeNull();
      expect(opened?.incidentNotifiedAt).not.toBeNull();
      const staleMismatch = await notifyDeskProviderIncident(server.deps, {
        workspaceId: world.workspaceId,
        credentialKey: keyA,
        credentialId: credA,
        incidentId: "dci_wrong_id",
        label: "Healthy Then Revoked",
        sectorId: world.sectorId,
        errorCode: "auth",
        errorStatus: 401,
      });
      expect(staleMismatch).toEqual([]);
      const alerts = await server.deps.db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.workspaceId, world.workspaceId),
            eq(notifications.kind, "desk_provider_incident"),
            sql`${notifications.source}->>'credentialKey' = ${keyA}`,
          ),
        );
      expect(alerts.length).toBeGreaterThanOrEqual(1);
      expect(alerts.every((n) => n.source.incidentId === opened?.incidentId)).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "mixed-price fallback deducts tool+follow-up steps, prices per candidate, and keeps cumulative telemetry on final thrown error",
    async () => {
      configureDeskCredentialHealthForTest({
        failureThreshold: 5,
        authCooldownMs: 60_000,
        providerCooldownMs: 30_000,
        probeLeaseMs: 30_000,
      });
      configureDeskTurnLimitsForTest({ maxTransientRetries: 0 });
      const world = await deskWorld(server, model, { debounceMs: 0 });
      const credA = await createAndGrantCredential(server, world.admin, world.workspaceId, world.sectorId, {
        label: "Cost A",
        apiKey: "sk-ant-cost-a",
      });
      const credB = await createAndGrantCredential(server, world.admin, world.workspaceId, world.sectorId, {
        label: "Cost B",
        apiKey: "sk-ant-cost-b",
      });
      await setSectorCredential(server, world.sectorId, credA);
      expect(
        (
          await world.patch({
            audienceMode: "open",
            deskConfig: {
              debounceMs: 0,
              tools: ["save_lead_field"],
              fallbackModels: [{ credentialId: credB, model: "model-b" }],
            },
          })
        ).status,
      ).toBe(200);
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("bridge missing");

      const priceA = datedPriceBook([
        {
          model: "model-a",
          from: "2020-01-01",
          price: { input: 10, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 },
        },
      ]);
      const priceB = datedPriceBook([
        {
          model: "model-b",
          from: "2020-01-01",
          price: { input: 100, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 },
        },
      ]);
      let callsA = 0;
      let callsB = 0;
      let failB = false;

      const streamEvents = (events: ModelEvent[], throwErr?: unknown) => ({
        async *[Symbol.asyncIterator]() {
          for (const ev of events) yield ev;
          if (throwErr) throw throwErr;
        },
      });

      const toolTurn = (id: string, value: string): ModelEvent => ({
        type: "turn",
        content: [{ type: "tool_use", id, name: "save_lead_field", input: { field: "name", value } }],
        raw: null,
        stop: "tool_use",
        usage: { inputTokens: 1_000, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 },
      });

      bindDeskRuntime(server.deps, {
        model: {
          async resolve({ model: modelId, credentialId }) {
            const isB = credentialId === credB;
            const resolvedModel = isB ? "model-b" : (modelId ?? "model-a");
            const provider: ModelProvider = {
              kind: "anthropic",
              keySource: "workspace",
              priceBook: isB ? priceB : priceA,
              stream() {
                if (!isB) {
                  callsA++;
                  if (callsA === 1) return streamEvents([toolTurn("tc-1", "Ana")]);
                  return streamEvents(
                    [],
                    new ModelError(
                      "overloaded",
                      "503 A follow-up failed",
                      { inputTokens: 1_000, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 },
                      undefined,
                      503,
                    ),
                  );
                }
                callsB++;
                if (failB) {
                  return streamEvents(
                    [],
                    new ModelError(
                      "overloaded",
                      "503 B failed",
                      { inputTokens: 1_000, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 },
                      undefined,
                      503,
                    ),
                  );
                }
                return streamEvents([toolTurn(`tc-b-${callsB}`, `Ana ${callsB}`)]);
              },
            };
            return { provider, model: resolvedModel, test: false };
          },
        },
      });

      const p1 = await admitInbound(server, bridge, {
        phone: "5511955000010",
        id: `s9-ok-${world.tag}`,
        body: "Run tool on A then exhaust B",
      });
      await server.deps.db
        .update(deskTurns)
        .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(deskTurns.id, p1.turn.id));
      await processDueDeskTurns(server.deps, { conversationId: p1.conv.id });
      await settle(server);

      expect(callsA).toBe(2);
      expect(callsB).toBe(2);
      const [attempt1] = await server.deps.db
        .select()
        .from(deskTurnAttempts)
        .where(eq(deskTurnAttempts.turnId, p1.turn.id));
      expect(attempt1?.inputTokens).toBe(4_000);
      expect(attempt1?.costUsd).toBeCloseTo(0.22, 6);

      callsA = 0;
      callsB = 0;
      failB = true;
      const p2 = await admitInbound(server, bridge, {
        phone: "5511955000011",
        id: `s9-err-${world.tag}`,
        body: "Both throw transient",
      });
      await server.deps.db
        .update(deskTurns)
        .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(deskTurns.id, p2.turn.id));
      await processDueDeskTurns(server.deps, { conversationId: p2.conv.id });
      await settle(server);

      const [attempt2] = await server.deps.db
        .select()
        .from(deskTurnAttempts)
        .where(eq(deskTurnAttempts.turnId, p2.turn.id));
      expect(attempt2?.inputTokens).toBe(3_000);
      expect(attempt2?.costUsd).toBeCloseTo(0.12, 6);
      expect(attempt2?.toolCallsJson.length).toBeGreaterThanOrEqual(1);
    },
    SERVER_TEST_MS,
  );
});
