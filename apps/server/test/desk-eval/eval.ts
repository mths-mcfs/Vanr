import type * as T from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { ModelError, type ModelEvent, type ModelRequest, type Usage } from "@vanr/engine/models/types";
import { and, asc, eq, sql } from "drizzle-orm";
import { admitWebhookInboundEvent, persistAndAdmitInboundMessage } from "../../src/desk/admission";
import { applyConversationPauseInTx } from "../../src/desk/escalation";
import { handleChannelFromMeEvent } from "../../src/desk/from-me";
import { DESK_PROVIDER_INCIDENT, invalidateCredentialHealthOnRotation } from "../../src/desk/health";
import { processDueDeskTurns } from "../../src/desk/turn-worker";
import type { RunningServer } from "../../src/server";
import { seedDeskSector } from "../desk-kit";
import { settle, signedIn } from "../harness";
import { call, ws } from "../route-calls";
import { memberOf, seedWorkspace } from "../seed";
import {
  replayAntiRepetitionConsultNoReply,
  replayCatalogNormalizeAndDrift,
  replayProcessIntentAndEffectsK2,
} from "./eval-scenarios";

export {
  replayAntiRepetitionConsultNoReply,
  replayCatalogNormalizeAndDrift,
  replayProcessIntentAndEffectsK2,
};

const {
  credentials,
  deskCredentialHealth,
  deskTurns,
  domainEvents,
  externalBridges,
  externalConversations,
  externalMessages,
  sectorMembers,
  sectors,
} = schema;

export type ReplayScenarioId =
  | "auth_401_outage"
  | "album_46_burst"
  | "cleides_from_me"
  | "catalog_normalize_and_drift"
  | "process_intent_and_effects_k2"
  | "anti_repetition_consult_no_reply";

export interface ReplayAssertion {
  name: string;
  passed: boolean;
  detail?: string;
}

export interface ReplayScenarioResult {
  id: ReplayScenarioId;
  passed: boolean;
  assertions: ReplayAssertion[];
  metrics: Record<string, number | string | boolean>;
  durationMs: number;
}

export interface ReplaySuiteReport {
  total: number;
  passed: number;
  failed: number;
  allPassed: boolean;
  scenarios: ReplayScenarioResult[];
}

export type ReplayModelTurn = Extract<ModelEvent, { type: "turn" }>;

export interface ReplayEnv {
  server: RunningServer;
  setModelHandler(fn: (req: ModelRequest, step: number) => Promise<ReplayModelTurn> | ReplayModelTurn): void;
  setFetchHandler(fn: (url: string, init?: RequestInit) => Promise<Response> | Response): void;
}

const DEFAULT_USAGE: Usage = {
  inputTokens: 100,
  cachedTokens: 0,
  cacheWriteTokens: 20,
  cacheWrite1hTokens: 20,
  outputTokens: 25,
};

export const turnText = (text: string): ReplayModelTurn => ({
  type: "turn",
  content: [{ type: "text", text }],
  raw: null,
  stop: "end_turn",
  usage: DEFAULT_USAGE,
});

export const turnToolUse = (
  id: string,
  name: string,
  input: Record<string, unknown>,
  text?: string,
): ReplayModelTurn => ({
  type: "turn",
  content: [
    ...(text ? [{ type: "text" as const, text }] : []),
    { type: "tool_use" as const, id, name, input },
  ],
  raw: null,
  stop: "tool_use",
  usage: DEFAULT_USAGE,
});

export function recorder(id: ReplayScenarioId) {
  const started = Date.now();
  const assertions: ReplayAssertion[] = [];
  const check = (name: string, passed: boolean, detail?: string) => {
    assertions.push(detail !== undefined ? { name, passed, detail } : { name, passed });
  };
  const finish = (metrics: Record<string, number | string | boolean>): ReplayScenarioResult => ({
    id,
    passed: assertions.every((a) => a.passed),
    assertions,
    metrics,
    durationMs: Math.max(0, Date.now() - started),
  });
  return { check, finish };
}

let worldSeq = 0;

export async function seedWorld(env: ReplayEnv, tag: string, bridgePatch: Record<string, unknown> = {}) {
  const n = ++worldSeq;
  const admin = await signedIn(env.server, "Ana", `replay-${tag}-${n}-${Date.now()}@desk.test`);
  const { workspaceId } = await seedWorkspace(env.server, admin, `Replay-${tag}-${n}`);
  const lead = await memberOf(
    env.server,
    workspaceId,
    "Beto",
    `replay-lead-${tag}-${n}-${Date.now()}@desk.test`,
  );
  const sectorId = await seedDeskSector(env.server, workspaceId, { name: `Setor-${tag}` });
  const db = env.server.deps.db;
  await db.insert(sectorMembers).values({ workspaceId, sectorId, userId: lead.user.id, role: "lead" });
  const w = ws(workspaceId);
  const created = await call(admin, "POST", `${w}/desk/bridges`, {
    platform: "whatsapp",
    provider: "uazapi",
    label: `Bridge-${tag}`,
    baseUrl: "https://gw.replay.test",
    apiToken: newId("fixture"),
    autoReplyEnabled: true,
    audienceMode: "open",
    sectorId,
    deskConfig: { debounceMs: 0 },
    ...bridgePatch,
  });
  if (created.status !== 201) throw new Error(`bridge create failed: ${JSON.stringify(created.body)}`);
  const bridge = (created.body as { bridge: T.DeskBridge }).bridge;
  const [bridgeRow] = await db.select().from(externalBridges).where(eq(externalBridges.id, bridge.id));
  const [sectorRow] = await db.select().from(sectors).where(eq(sectors.id, sectorId));
  if (!bridgeRow || !sectorRow) throw new Error("Failed to load seeded bridge or sector");
  return { workspaceId, admin, lead, sectorId, sectorRow, bridge, bridgeRow, db, w };
}

export async function replayAuth401Outage(env: ReplayEnv): Promise<ReplayScenarioResult> {
  const rec = recorder("auth_401_outage");
  const world = await seedWorld(env, "401", { deskConfig: { debounceMs: 0, autoReplyDeadlineMinutes: 30 } });
  const { db, workspaceId, sectorId, bridgeRow, admin } = world;

  const credId = newId("crd");
  await db.insert(credentials).values({
    id: credId,
    workspaceId,
    label: "A4IMOV Key",
    provider: "anthropic",
    secret: newId("cred_before"),
    keyPreview: "sk-old",
    createdBy: admin.user.id,
  });
  await db
    .update(sectors)
    .set({ executionProfile: { credentialId: credId } })
    .where(eq(sectors.id, sectorId));

  let rotated = false;
  let modelCalls = 0;
  env.setModelHandler(async () => {
    modelCalls += 1;
    if (!rotated) throw new ModelError("auth", "401 invalid x-api-key");
    return turnText("Resposta após rotação");
  });
  const sentBodies: string[] = [];
  env.setFetchHandler((_url, init) => {
    sentBodies.push(String(init?.body ?? ""));
    return Response.json({ ok: true, messageid: `wamid-401-${sentBodies.length}` });
  });

  const now = new Date();
  const recent = await db.transaction((tx) =>
    persistAndAdmitInboundMessage(tx as unknown as Db, env.server.deps, {
      bridge: bridgeRow,
      externalMessageId: "in-401-recent",
      externalKey: "chat:5511900001111",
      contactHandle: "5511900001111",
      contactName: "Cliente Recente",
      body: "Oi, tem apto disponível?",
      preview: "Oi",
      attachments: [],
      meta: { source: "external:uazapi" },
      target: "5511900001111",
      isGroup: false,
      now,
    }),
  );
  const expired = await db.transaction((tx) =>
    persistAndAdmitInboundMessage(tx as unknown as Db, env.server.deps, {
      bridge: bridgeRow,
      externalMessageId: "in-401-expired",
      externalKey: "chat:5511900002222",
      contactHandle: "5511900002222",
      contactName: "Cliente Antigo",
      body: "Oi, preciso de atendimento",
      preview: "Oi",
      attachments: [],
      meta: { source: "external:uazapi" },
      target: "5511900002222",
      isGroup: false,
      now,
    }),
  );
  if (recent.kind !== "created" || expired.kind !== "created") {
    rec.check("admissions_created", false);
    return rec.finish({ modelCalls });
  }

  await processDueDeskTurns(env.server.deps);
  await settle(env.server);

  const [healthRow] = await db
    .select()
    .from(deskCredentialHealth)
    .where(
      and(
        eq(deskCredentialHealth.workspaceId, workspaceId),
        eq(deskCredentialHealth.credentialKey, `cred:${credId}`),
      ),
    );
  const turnsDuring = await db.select().from(deskTurns).where(eq(deskTurns.workspaceId, workspaceId));
  const incidents = await db
    .select()
    .from(domainEvents)
    .where(and(eq(domainEvents.workspaceId, workspaceId), eq(domainEvents.type, DESK_PROVIDER_INCIDENT)));
  const handoffsDuring = await db
    .select()
    .from(domainEvents)
    .where(and(eq(domainEvents.workspaceId, workspaceId), eq(domainEvents.type, "desk.handoff_requested")));

  rec.check(
    "health_opened_on_first_401",
    healthRow?.state === "open" && healthRow.lastErrorStatus === 401,
    healthRow?.state,
  );
  rec.check("single_incident_event", incidents.length === 1, String(incidents.length));
  rec.check("zero_false_handoff_cascade", handoffsDuring.length === 0, String(handoffsDuring.length));
  rec.check(
    "turns_wait_for_provider",
    turnsDuring.length === 2 && turnsDuring.every((t) => t.status === "waiting_provider"),
    turnsDuring.map((t) => t.status).join(","),
  );

  await db
    .update(deskTurns)
    .set({
      autoReplyDeadlineAt: sql`clock_timestamp() - interval '2 minutes'`,
      availableAt: sql`clock_timestamp() - interval '1 second'`,
    })
    .where(eq(deskTurns.conversationId, expired.conv.id));

  rotated = true;
  await db
    .update(credentials)
    .set({ secret: newId("cred_after") })
    .where(eq(credentials.id, credId));
  await invalidateCredentialHealthOnRotation(env.server.deps, workspaceId, credId);
  await processDueDeskTurns(env.server.deps);
  await settle(env.server);

  const [recentTurn] = await db.select().from(deskTurns).where(eq(deskTurns.conversationId, recent.conv.id));
  const [expiredTurn] = await db
    .select()
    .from(deskTurns)
    .where(eq(deskTurns.conversationId, expired.conv.id));
  const expiredOutbound = await db
    .select()
    .from(externalMessages)
    .where(
      and(eq(externalMessages.conversationId, expired.conv.id), eq(externalMessages.direction, "outbound")),
    );
  const recentOutbound = await db
    .select()
    .from(externalMessages)
    .where(
      and(eq(externalMessages.conversationId, recent.conv.id), eq(externalMessages.direction, "outbound")),
    );
  const handoffsAfter = await db
    .select()
    .from(domainEvents)
    .where(and(eq(domainEvents.workspaceId, workspaceId), eq(domainEvents.type, "desk.handoff_requested")));

  rec.check("recent_turn_resumed_done", recentTurn?.status === "done", recentTurn?.status);
  rec.check("recent_turn_replied", recentOutbound.length === 1, String(recentOutbound.length));
  rec.check(
    "expired_turn_escalated",
    expiredTurn?.status === "escalated" && expiredTurn.lastErrorCode === "auto_reply_deadline_exceeded",
    `${expiredTurn?.status}:${expiredTurn?.lastErrorCode}`,
  );
  rec.check("expired_turn_no_zombie_reply", expiredOutbound.length === 0, String(expiredOutbound.length));
  rec.check("expired_turn_handoff_emitted", handoffsAfter.length === 1, String(handoffsAfter.length));

  return rec.finish({ modelCalls, incidents: incidents.length, sent: sentBodies.length });
}

export async function replayAlbum46Burst(env: ReplayEnv): Promise<ReplayScenarioResult> {
  const rec = recorder("album_46_burst");
  const world = await seedWorld(env, "album46", {
    deskConfig: {
      debounceMs: 60,
      openPolicy: { maxMessagesPerContactPerMin: 120, maxNewContactsPerDay: 500 },
    },
  });
  const { db, workspaceId, bridgeRow } = world;
  const phone = "5511988880046";

  const sentBodies: string[] = [];
  env.setModelHandler(async () => turnText("Recebi seu álbum completo com as 46 fotos!"));
  env.setFetchHandler((_url, init) => {
    sentBodies.push(String(init?.body ?? ""));
    return Response.json({ ok: true, messageid: `wamid-album-${sentBodies.length}` });
  });

  const admissions = await Promise.all(
    Array.from({ length: 46 }, (_, i) =>
      admitWebhookInboundEvent(env.server.deps, {
        bridge: bridgeRow,
        externalMessageId: `album-photo-${i + 1}`,
        externalKey: `chat:${phone}`,
        contactHandle: phone,
        contactName: "Corretor Álbum",
        body: "",
        preview: "[image]",
        attachments: [{ kind: "image", name: `foto-${i + 1}.jpg`, mediaStatus: "ready" }],
        meta: { source: "external:uazapi" },
        targetOf: () => ({ target: phone, isGroup: false }),
      }),
    ),
  );
  const created = admissions.filter((a) => a.kind === "created");
  const convId = created[0]?.conv.id ?? "";

  await db
    .update(deskTurns)
    .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
    .where(eq(deskTurns.conversationId, convId));

  await processDueDeskTurns(env.server.deps, { conversationId: convId });
  await settle(env.server);

  const inboundRows = await db
    .select()
    .from(externalMessages)
    .where(and(eq(externalMessages.conversationId, convId), eq(externalMessages.direction, "inbound")))
    .orderBy(asc(externalMessages.inboundSeq));
  const outboundRows = await db
    .select()
    .from(externalMessages)
    .where(and(eq(externalMessages.conversationId, convId), eq(externalMessages.direction, "outbound")));

  const seqs = inboundRows.map((m) => m.inboundSeq);
  const contiguous = seqs.length === 46 && seqs.every((s, idx) => s === idx + 1);
  rec.check(
    "all_46_persisted_eligible",
    inboundRows.every((m) => m.admissionStatus === "eligible"),
    String(inboundRows.length),
  );
  rec.check("monotonic_seq_1_to_46", contiguous, `count=${seqs.length}`);
  rec.check(
    "exactly_one_outbound_reply",
    outboundRows.length === 1 && sentBodies.length === 1,
    `${outboundRows.length}/${sentBodies.length}`,
  );

  const starvConvId = newId("ecv");
  const past = new Date(Date.now() - 10_000);
  await db.insert(externalConversations).values({
    id: starvConvId,
    workspaceId,
    bridgeId: bridgeRow.id,
    platform: "whatsapp",
    destinationEpoch: bridgeRow.destinationEpoch,
    externalKey: "chat:starvation",
    contactHandle: "5511988880099",
    inboundSeq: 1,
    createdAt: past,
    updatedAt: past,
  });
  await db.insert(deskTurns).values({
    id: newId("dtn"),
    workspaceId,
    sectorId: world.sectorId,
    bridgeId: bridgeRow.id,
    conversationId: starvConvId,
    destinationEpoch: bridgeRow.destinationEpoch,
    firstInboundSeq: 1,
    lastInboundSeq: 1,
    wantedSeq: 1,
    claimedSeq: 1,
    status: "running",
    claimToken: "dtc_starv",
    leaseUntil: new Date(Date.now() + 60_000),
    availableAt: past,
    maxWaitAt: past,
    autoReplyDeadlineAt: new Date(Date.now() + 600_000),
    createdAt: past,
    updatedAt: past,
  });
  const late = await db.transaction((tx) =>
    persistAndAdmitInboundMessage(tx as unknown as Db, env.server.deps, {
      bridge: bridgeRow,
      externalMessageId: "album-late-47",
      existingConversationId: starvConvId,
      externalKey: "chat:starvation",
      contactHandle: "5511988880099",
      contactName: "Corretor Álbum",
      body: "Foto extra após maxWaitAt",
      preview: "Foto extra",
      attachments: [],
      meta: { source: "external:uazapi" },
      target: "5511988880099",
      isGroup: false,
      now: new Date(),
    }),
  );
  rec.check(
    "anti_starvation_does_not_abort_after_max_wait",
    late.kind === "created" &&
      late.turnAction === "queued_behind_running" &&
      late.shouldAbortInFlight === false,
    late.kind === "created" ? `${late.turnAction}:abort=${late.shouldAbortInFlight}` : late.kind,
  );

  return rec.finish({ admitted: created.length, replies: outboundRows.length });
}

export async function replayCleidesFromMe(env: ReplayEnv): Promise<ReplayScenarioResult> {
  const rec = recorder("cleides_from_me");
  const world = await seedWorld(env, "cleides", {
    deskConfig: {
      debounceMs: 0,
      autoGreetingPatterns: ["Olá! Em breve retornaremos."],
      openPolicy: { pauseOnHumanReply: true },
    },
  });
  const { db, workspaceId, bridgeRow } = world;
  const phone = "5511977770001";

  env.setModelHandler(async () => turnText("Olá Cleides! Como posso ajudar?"));
  env.setFetchHandler(() => Response.json({ ok: true, messageid: "wamid-cleides-api-1" }));

  const admitted = await db.transaction((tx) =>
    persistAndAdmitInboundMessage(tx as unknown as Db, env.server.deps, {
      bridge: bridgeRow,
      externalMessageId: "cleides-in-1",
      externalKey: `chat:${phone}`,
      contactHandle: phone,
      contactName: "Cleides",
      body: "Oi, vi um apartamento",
      preview: "Oi",
      attachments: [],
      meta: { source: "external:uazapi" },
      target: phone,
      isGroup: false,
      now: new Date(),
    }),
  );
  if (admitted.kind !== "created") {
    rec.check("inbound_admitted", false);
    return rec.finish({});
  }
  const convId = admitted.conv.id;
  await processDueDeskTurns(env.server.deps, { conversationId: convId });
  await settle(env.server);

  const echoRes = await handleChannelFromMeEvent(env.server.deps, bridgeRow, {
    externalMessageId: "wamid-cleides-api-1",
    externalKey: `chat:${phone}`,
    contactHandle: phone,
    senderId: "me",
    senderName: "Bot",
    body: "Olá Cleides! Como posso ajudar?",
    attachments: [],
    fromMe: true,
    wasSentByApi: false,
  });
  const [afterEcho] = await db
    .select()
    .from(externalConversations)
    .where(eq(externalConversations.id, convId));
  rec.check(
    "echo_never_pauses",
    echoRes.kind === "echo" && afterEcho?.pauseReason === null,
    `${echoRes.kind}:${afterEcho?.pauseReason}`,
  );

  const greetingRes = await handleChannelFromMeEvent(env.server.deps, bridgeRow, {
    externalMessageId: "wamid-cleides-greeting",
    externalKey: `chat:${phone}`,
    contactHandle: phone,
    senderId: "me",
    senderName: "WA Business",
    body: "Olá! Em breve retornaremos.",
    attachments: [],
    fromMe: true,
    wasSentByApi: false,
  });
  const [afterGreeting] = await db
    .select()
    .from(externalConversations)
    .where(eq(externalConversations.id, convId));
  rec.check(
    "auto_greeting_never_pauses",
    greetingRes.kind === "ignored" &&
      greetingRes.reason === "auto_greeting" &&
      afterGreeting?.pauseReason === null,
    `${greetingRes.kind}:${afterGreeting?.pauseReason}`,
  );

  const humanRes = await handleChannelFromMeEvent(env.server.deps, bridgeRow, {
    externalMessageId: "wamid-cleides-phone",
    externalKey: `chat:${phone}`,
    contactHandle: phone,
    senderId: "me",
    senderName: "Ana celular",
    body: "Oi Cleides, já te mando o vídeo!",
    attachments: [],
    fromMe: true,
    wasSentByApi: false,
  });
  const [afterHuman] = await db
    .select()
    .from(externalConversations)
    .where(eq(externalConversations.id, convId));
  rec.check(
    "phone_human_reply_pauses_ai",
    humanRes.kind === "human_reply" && humanRes.paused && afterHuman?.pauseReason === "human_reply",
    `${humanRes.kind}:${afterHuman?.pauseReason}`,
  );

  const hierarchyOk = await db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    let cur = afterHuman as typeof externalConversations.$inferSelect;
    const h = await applyConversationPauseInTx(tx, { workspaceId, conversation: cur, reason: "handoff" });
    cur = h.conv;
    const low1 = await applyConversationPauseInTx(tx, {
      workspaceId,
      conversation: cur,
      reason: "human_reply",
    });
    const t = await applyConversationPauseInTx(tx, { workspaceId, conversation: cur, reason: "takeover" });
    cur = t.conv;
    const low2 = await applyConversationPauseInTx(tx, { workspaceId, conversation: cur, reason: "handoff" });
    const op = await applyConversationPauseInTx(tx, { workspaceId, conversation: cur, reason: "operator" });
    cur = op.conv;
    const low3 = await applyConversationPauseInTx(tx, { workspaceId, conversation: cur, reason: "takeover" });
    const low4 = await applyConversationPauseInTx(tx, {
      workspaceId,
      conversation: cur,
      reason: "human_reply",
    });
    return (
      h.applied &&
      low1.downgradedBlocked &&
      t.applied &&
      low2.downgradedBlocked &&
      op.applied &&
      low3.downgradedBlocked &&
      low4.downgradedBlocked &&
      low4.conv.pauseReason === "operator"
    );
  });
  rec.check("pause_hierarchy_enforced", hierarchyOk);

  return rec.finish({ echo: echoRes.kind, greeting: greetingRes.kind, human: humanRes.kind });
}

export async function runA4imovReplaySuite(env: ReplayEnv): Promise<ReplaySuiteReport> {
  const scenarios = [
    await replayAuth401Outage(env),
    await replayAlbum46Burst(env),
    await replayCleidesFromMe(env),
    await replayCatalogNormalizeAndDrift(env),
    await replayProcessIntentAndEffectsK2(env),
    await replayAntiRepetitionConsultNoReply(env),
  ];
  const passed = scenarios.filter((s) => s.passed).length;
  return {
    total: scenarios.length,
    passed,
    failed: scenarios.length - passed,
    allPassed: passed === scenarios.length,
    scenarios,
  };
}
