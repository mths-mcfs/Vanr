import type * as T from "@vanr/contract";
import type { ProcessLaunchPort } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, sql } from "drizzle-orm";
import { createDatabase } from "../../src/bases/write";
import { persistAndAdmitInboundMessage } from "../../src/desk/admission";
import { searchDeskCatalog } from "../../src/desk/catalog";
import { captureDeskBaseGrants, sectorDeskFilterDrift } from "../../src/desk/catalog-projection";
import { DESK_NO_REPLY, DESK_TEAM_CONSULT_REQUESTED, deskConsult } from "../../src/desk/consult";
import { sendDeskMessageWithEffect } from "../../src/desk/effects";
import { applyConversationPauseInTx } from "../../src/desk/escalation";
import {
  loadConversationDeskFacts,
  recordLeadFieldsAsFactsInTx,
  recordOutboundAskedQuestionsInTx,
} from "../../src/desk/facts";
import { handleDeskProcessRequested } from "../../src/desk/intents";
import { processDueDeskTurns } from "../../src/desk/turn-worker";
import { toBusEvent } from "../../src/events/bus";
import { saveDeskOutcome } from "../../src/integrations/desk-compiler";
import { settle } from "../harness";
import {
  type ReplayEnv,
  type ReplayScenarioResult,
  recorder,
  seedWorld,
  turnText,
  turnToolUse,
} from "./eval";

const {
  dbTables,
  dbViews,
  decisionItems,
  deskIntents,
  deskTurnAttempts,
  deskTurns,
  domainEvents,
  externalBridges,
  externalConversations,
  externalMessages,
  notifications,
  processes,
} = schema;

export async function replayCatalogNormalizeAndDrift(env: ReplayEnv): Promise<ReplayScenarioResult> {
  const rec = recorder("catalog_normalize_and_drift");
  const world = await seedWorld(env, "catalog", { deskConfig: { debounceMs: 0, tools: ["catalog_search"] } });
  const { db, workspaceId, sectorId, admin, bridgeRow } = world;
  const now = new Date();
  const by: T.ActorRef = { type: "person", id: admin.user.id };

  const titleProp = { id: "p_title", name: "Título", type: "text" as const };
  const codeProp = { id: "p_code", name: "Código", type: "text" as const };
  const urlProp = { id: "p_url", name: "URL", type: "url" as const };
  const statusProp = { id: "p_status", name: "Status", type: "text" as const };
  const secretProp = { id: "p_comm", name: "Comissão", type: "text" as const };
  const created = await createDatabase(env.server.deps, {
    workspaceId,
    title: "A4IMOV Catálogo",
    sectorId,
    actor: by,
    titlePropId: titleProp.id,
    defs: [titleProp, codeProp, urlProp, statusProp, secretProp],
    rows: [
      {
        [titleProp.id]: "Apartamento Jardins",
        [codeProp.id]: "AP-104",
        [urlProp.id]: "https://www.a4imov.com.br/imovel/AP-104",
        [statusProp.id]: "available",
        [secretProp.id]: "SEGREDO_COMISSAO_6PCT",
      },
      {
        [titleProp.id]: "Apartamento Vendido",
        [codeProp.id]: "AP-205",
        [urlProp.id]: "https://www.a4imov.com.br/imovel/AP-205",
        [statusProp.id]: "sold",
        [secretProp.id]: "SEGREDO_VENDIDO",
      },
    ],
  });
  const [table] = await db.select().from(dbTables).where(eq(dbTables.databaseId, created.id));
  if (!table) throw new Error("expected table");
  const [view] = await db.select().from(dbViews).where(eq(dbViews.databaseId, created.id));
  if (!view) throw new Error("expected view");
  await db
    .update(dbViews)
    .set({ config: { filter: { prop: statusProp.id, op: "eq", value: "available" } } })
    .where(eq(dbViews.id, view.id));

  const grants = await captureDeskBaseGrants(
    db,
    workspaceId,
    [
      {
        databaseId: created.id,
        viewIds: [view.id],
        columns: [titleProp.id, codeProp.id, urlProp.id],
      },
    ],
    now,
  );
  const deskConfig = { ...bridgeRow.deskConfig, bases: grants };
  await db.update(externalBridges).set({ deskConfig }).where(eq(externalBridges.id, bridgeRow.id));
  const snap = { workspaceId, bridgeId: bridgeRow.id, sectorId };

  const urlSearch = await searchDeskCatalog(
    env.server.deps,
    { id: bridgeRow.id, deskConfig },
    snap,
    { query: "https://a4imov.com.br//imovel//AP-104?utm_source=ig", limit: 5 },
    new AbortController().signal,
  );
  const codeSearch = await searchDeskCatalog(
    env.server.deps,
    { id: bridgeRow.id, deskConfig },
    snap,
    { query: "AP104", limit: 5 },
    new AbortController().signal,
  );

  rec.check(
    "double_slash_url_exact",
    urlSearch.status === "exact" && urlSearch.items.length === 1,
    urlSearch.status,
  );
  rec.check(
    "hyphen_free_code_exact",
    codeSearch.status === "exact" && codeSearch.items.length === 1,
    codeSearch.status,
  );
  rec.check(
    "no_private_column_or_sold_leak",
    !JSON.stringify(urlSearch).includes("SEGREDO_") &&
      !JSON.stringify(urlSearch).includes("AP-205") &&
      !JSON.stringify(codeSearch).includes("SEGREDO_") &&
      !JSON.stringify(codeSearch).includes("AP-205"),
  );

  await db
    .update(dbTables)
    .set({ defs: [titleProp, codeProp, urlProp, secretProp] })
    .where(eq(dbTables.id, table.id));
  await db.update(dbViews).set({ config: {} }).where(eq(dbViews.id, view.id));

  const driftList = await sectorDeskFilterDrift(db, workspaceId, sectorId);
  const afterDrift = await searchDeskCatalog(
    env.server.deps,
    { id: bridgeRow.id, deskConfig },
    snap,
    { query: "AP104", limit: 5 },
    new AbortController().signal,
  );
  rec.check("view_drift_detected", driftList.length === 1, String(driftList.length));
  rec.check(
    "pruned_view_fails_closed_unavailable",
    afterDrift.status === "unavailable" &&
      afterDrift.items.length === 0 &&
      !JSON.stringify(afterDrift).includes("SEGREDO_"),
    afterDrift.status,
  );

  return rec.finish({
    urlStatus: urlSearch.status,
    codeStatus: codeSearch.status,
    driftStatus: afterDrift.status,
  });
}

export async function replayProcessIntentAndEffectsK2(env: ReplayEnv): Promise<ReplayScenarioResult> {
  const rec = recorder("process_intent_and_effects_k2");
  const template = "Recebemos seu pedido e nossa equipe vai retornar.";
  const intakeId = newId("prc");
  const world = await seedWorld(env, "k2", {
    deskConfig: {
      debounceMs: 0,
      tools: ["trigger_sector_process"],
      processReplyTemplate: template,
    },
  });
  const { db, workspaceId, sectorId, sectorRow, bridgeRow } = world;
  await db.insert(processes).values({
    id: intakeId,
    workspaceId,
    sectorId,
    name: "Agendar Visita",
    description: "Inicia processo de visita",
    status: "active",
  });
  await db
    .update(externalBridges)
    .set({ intakeProcessId: intakeId })
    .where(eq(externalBridges.id, bridgeRow.id));
  const [liveBridge] = await db.select().from(externalBridges).where(eq(externalBridges.id, bridgeRow.id));
  if (!liveBridge) {
    rec.check("bridge_loaded", false);
    return rec.finish({});
  }

  env.setFetchHandler(() => Response.json({ ok: true, messageid: "wamid-k2-1" }));

  const admitted = await db.transaction((tx) =>
    persistAndAdmitInboundMessage(tx as unknown as Db, env.server.deps, {
      bridge: liveBridge,
      externalMessageId: "k2-in-1",
      externalKey: "chat:5511966660001",
      contactHandle: "5511966660001",
      contactName: "Lead K2",
      body: "Quero agendar uma visita",
      preview: "Visita",
      attachments: [],
      meta: { source: "external:uazapi" },
      target: "5511966660001",
      isGroup: false,
      now: new Date(),
    }),
  );
  if (admitted.kind !== "created") {
    rec.check("inbound_admitted", false);
    return rec.finish({});
  }
  const convId = admitted.conv.id;

  const saved = await saveDeskOutcome(env.server.deps, {
    snap: {
      workspaceId,
      bridgeId: liveBridge.id,
      version: liveBridge.version,
      epoch: liveBridge.destinationEpoch,
      sectorId,
      conversationId: convId,
    },
    out: {
      target: "5511966660001",
      isGroup: false,
      sectorName: sectorRow.name,
    },
    batch: [admitted.msg],
    result: {
      outcome: {
        kind: "triggered_process",
        process: "intake",
        summary: "Visita AP-104",
        fields: { unit: "AP-104" },
        text: "TEXTO LIVRE DO LLM QUE DEVE SER IGNORADO",
      },
      leadFields: {},
    },
    processIds: new Map([["intake", intakeId]]),
  });

  const [templateMsg] =
    saved.kind === "saved" && saved.messageId
      ? await db.select().from(externalMessages).where(eq(externalMessages.id, saved.messageId))
      : [];
  rec.check("fixed_template_sent", templateMsg?.body === template, templateMsg?.body);

  const [requestedEvt] = await db
    .select()
    .from(domainEvents)
    .where(and(eq(domainEvents.workspaceId, workspaceId), eq(domainEvents.type, "desk.process_requested")));
  const rejectLauncher: ProcessLaunchPort = {
    async launch() {
      return { ok: false, reason: "process_paused" };
    },
  };
  if (requestedEvt) {
    await handleDeskProcessRequested(env.server.deps, rejectLauncher, toBusEvent(requestedEvt), {
      id: convId,
      bridgeId: liveBridge.id,
      destinationEpoch: liveBridge.destinationEpoch,
      bindingRevision: liveBridge.version,
      contactName: "Lead K2",
      contactHandle: "5511966660001",
    });
  }
  const [intentRow] = await db.select().from(deskIntents).where(eq(deskIntents.conversationId, convId));
  const rejectNotifs = await db
    .select()
    .from(notifications)
    .where(
      and(
        eq(notifications.workspaceId, workspaceId),
        sql`${notifications.source}->>'conversationId' = ${convId}`,
      ),
    );
  rec.check(
    "rejected_intent_recorded_and_notified",
    intentRow?.status === "rejected" &&
      intentRow.rejectionReason === "process_paused" &&
      rejectNotifs.length >= 1,
    `${intentRow?.status}:${intentRow?.rejectionReason}:notifs=${rejectNotifs.length}`,
  );

  const paused = await db.transaction((tx) =>
    applyConversationPauseInTx(tx as unknown as Db, {
      workspaceId,
      conversation: admitted.conv,
      reason: "operator",
    }),
  );
  rec.check("operator_pause_applied", paused.applied && paused.conv.pauseReason === "operator");
  const procReturn = await sendDeskMessageWithEffect(
    env.server.deps,
    {
      workspaceId,
      conversationId: convId,
      effectKey: "k2-ok",
      origin: "process",
      body: "Retorno oficial do processo",
      sources: [
        { kind: "faq_external_official", official: true, docKind: "faq_external", restrictedAccess: false },
      ],
      expectedBridgeId: liveBridge.id,
      expectedDestinationEpoch: liveBridge.destinationEpoch,
      expectedBindingRevision: liveBridge.version,
    },
    { dispatch: async () => true },
  );
  rec.check("process_return_ignores_ai_pause", procReturn.kind === "sent", procReturn.kind);

  const epochBlocked = await sendDeskMessageWithEffect(
    env.server.deps,
    {
      workspaceId,
      conversationId: convId,
      effectKey: "k2-epoch",
      origin: "process",
      body: "Epoch inválido",
      expectedBridgeId: liveBridge.id,
      expectedDestinationEpoch: liveBridge.destinationEpoch + 99,
      expectedBindingRevision: liveBridge.version,
    },
    { dispatch: async () => true },
  );
  rec.check(
    "process_return_blocks_epoch_mismatch",
    epochBlocked.kind === "denied" && epochBlocked.reason === "destination_epoch_mismatch",
    epochBlocked.kind === "denied" ? epochBlocked.reason : epochBlocked.kind,
  );

  await db.update(externalBridges).set({ enabled: false }).where(eq(externalBridges.id, liveBridge.id));
  const pausedBlocked = await sendDeskMessageWithEffect(
    env.server.deps,
    {
      workspaceId,
      conversationId: convId,
      effectKey: "k2-paused",
      origin: "process",
      body: "Bridge pausada",
      expectedBridgeId: liveBridge.id,
      expectedDestinationEpoch: liveBridge.destinationEpoch,
      expectedBindingRevision: liveBridge.version,
    },
    { dispatch: async () => true },
  );
  rec.check(
    "process_return_blocks_paused_bridge",
    pausedBlocked.kind === "denied" && pausedBlocked.reason === "bridge_paused",
    pausedBlocked.kind === "denied" ? pausedBlocked.reason : pausedBlocked.kind,
  );

  await db.update(externalBridges).set({ enabled: true }).where(eq(externalBridges.id, liveBridge.id));
  const privateAsk = await sendDeskMessageWithEffect(
    env.server.deps,
    {
      workspaceId,
      conversationId: convId,
      effectKey: "k2-priv",
      origin: "process",
      body: "Dado privado do processo",
      sources: [{ kind: "internal_note" }],
      expectedBridgeId: liveBridge.id,
      expectedDestinationEpoch: liveBridge.destinationEpoch,
      expectedBindingRevision: liveBridge.version,
    },
    { dispatch: async () => true },
  );
  rec.check(
    "private_source_triggers_ask_rule_of_two",
    privateAsk.kind === "approval_required" &&
      privateAsk.reason === "rule_of_two" &&
      privateAsk.flags.includes("B"),
    privateAsk.kind === "approval_required"
      ? `${privateAsk.reason}:${privateAsk.flags.join(",")}`
      : privateAsk.kind,
  );

  return rec.finish({ intentStatus: intentRow?.status ?? "missing", askKind: privateAsk.kind });
}

export async function replayAntiRepetitionConsultNoReply(env: ReplayEnv): Promise<ReplayScenarioResult> {
  const rec = recorder("anti_repetition_consult_no_reply");
  const world = await seedWorld(env, "quality", { deskConfig: { debounceMs: 0 } });
  const { db, workspaceId, sectorId, bridgeRow } = world;
  const phone = "5511955550001";
  const convId = newId("ecv");
  const baseMs = Date.now() - 120_000;

  await db.insert(externalConversations).values({
    id: convId,
    workspaceId,
    bridgeId: bridgeRow.id,
    platform: "whatsapp",
    destinationEpoch: bridgeRow.destinationEpoch,
    externalKey: `chat:${phone}`,
    contactHandle: phone,
    contactName: "Carlos",
    inboundSeq: 31,
    createdAt: new Date(baseMs),
    updatedAt: new Date(baseMs),
  });

  const historyMsgs: Array<typeof externalMessages.$inferInsert> = [];
  let seq = 0;
  for (let i = 1; i <= 62; i++) {
    const isIn = i % 2 === 1;
    historyMsgs.push({
      id: newId("ems"),
      workspaceId,
      conversationId: convId,
      bridgeId: bridgeRow.id,
      destinationEpoch: bridgeRow.destinationEpoch,
      direction: isIn ? "inbound" : "outbound",
      senderType: isIn ? "contact" : "agent",
      body: `Mensagem histórica ${i}`,
      inboundSeq: isIn ? ++seq : null,
      deliveryStatus: isIn ? "received" : "sent",
      admissionStatus: isIn ? "eligible" : null,
      createdAt: new Date(baseMs + i * 500),
      updatedAt: new Date(baseMs + i * 500),
    });
  }
  await db.insert(externalMessages).values(historyMsgs);
  const firstMsgId = historyMsgs[0]?.id ?? null;

  await db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    await recordLeadFieldsAsFactsInTx(tx, {
      workspaceId,
      bridgeId: bridgeRow.id,
      conversationId: convId,
      destinationEpoch: bridgeRow.destinationEpoch,
      fields: { name: "Carlos", email: "carlos@a4imov.test" },
      sourceMessageId: firstMsgId,
    });
    await recordOutboundAskedQuestionsInTx(tx, {
      workspaceId,
      bridgeId: bridgeRow.id,
      conversationId: convId,
      destinationEpoch: bridgeRow.destinationEpoch,
      body: "Qual o melhor horário para visita?",
      sourceMessageId: historyMsgs[1]?.id ?? null,
    });
  });

  const facts = await loadConversationDeskFacts(db, workspaceId, convId);
  rec.check(
    "facts_preserved_past_60_messages",
    facts.leadFields.name === "Carlos" &&
      facts.leadFields.email === "carlos@a4imov.test" &&
      facts.askedQuestions.some((q) => q.key === "preferred_time"),
  );

  env.setFetchHandler(() => Response.json({ ok: true, messageid: `wamid-q-${Date.now()}-${Math.random()}` }));

  let mode: "repeat" | "consult" | "no_reply" = "repeat";
  env.setModelHandler(async (_req, step) => {
    if (mode === "repeat") {
      if (step === 0) return turnText("Qual é o seu nome e qual o melhor horário para visita?");
      return turnText("Perfeito Carlos, já anotei seu contato e sigo com as opções!");
    }
    if (mode === "consult") {
      if (step === 0) {
        return turnToolUse(
          "tu_consult_1",
          "consult_team",
          { question: "Aceita pet de grande porte?", summary: "Cliente perguntou sobre pet" },
          "Vou confirmar sobre pet com a equipe e já te retorno; o condomínio tem vaga coberta.",
        );
      }
      return turnText("Vou confirmar sobre pet com a equipe e já te retorno; o condomínio tem vaga coberta.");
    }
    return turnToolUse("tu_noreply_1", "no_reply", {
      reason: "acknowledgment_only",
      summary: "Cliente disse apenas obrigado",
    });
  });

  const admitMsg = async (extId: string, body: string) => {
    const res = await db.transaction((tx) =>
      persistAndAdmitInboundMessage(tx as unknown as Db, env.server.deps, {
        bridge: bridgeRow,
        externalMessageId: extId,
        existingConversationId: convId,
        externalKey: `chat:${phone}`,
        contactHandle: phone,
        contactName: "Carlos",
        body,
        preview: body,
        attachments: [],
        meta: { source: "external:uazapi" },
        target: phone,
        isGroup: false,
        now: new Date(),
      }),
    );
    if (res.kind !== "created") throw new Error("admission failed");
    await processDueDeskTurns(env.server.deps, { conversationId: convId });
    await settle(env.server);
    return res.turn?.id ?? "";
  };

  const repeatTurnId = await admitMsg("q-in-repeat", "Me passa mais detalhes");
  const [repeatAttempt] = await db
    .select()
    .from(deskTurnAttempts)
    .where(eq(deskTurnAttempts.turnId, repeatTurnId));
  const [repeatTurn] = await db.select().from(deskTurns).where(eq(deskTurns.id, repeatTurnId));
  const rq = repeatAttempt?.metaJson.repeatedQuestion;
  rec.check(
    "single_guided_retry_resolved_repetition",
    repeatTurn?.status === "done" && rq?.detected === true && rq.retried === true && rq.resolved === true,
    `${repeatTurn?.status}:${JSON.stringify(rq)}`,
  );

  mode = "consult";
  await admitMsg("q-in-consult", "Aceita pet grande e tem vaga?");
  const consultEvts = await db
    .select()
    .from(domainEvents)
    .where(
      and(eq(domainEvents.workspaceId, workspaceId), eq(domainEvents.type, DESK_TEAM_CONSULT_REQUESTED)),
    );
  const subscriber = deskConsult(env.server.deps);
  for (const evt of consultEvts) await subscriber.handle(toBusEvent(evt));
  const [afterConsult] = await db
    .select()
    .from(externalConversations)
    .where(eq(externalConversations.id, convId));
  const consultDecisions = await db
    .select()
    .from(decisionItems)
    .where(
      and(
        eq(decisionItems.workspaceId, workspaceId),
        eq(decisionItems.sectorId, sectorId),
        eq(decisionItems.kind, "knowledge_gap"),
        eq(decisionItems.subjectId, convId),
      ),
    );
  const consultOutbound = await db
    .select()
    .from(externalMessages)
    .where(and(eq(externalMessages.conversationId, convId), eq(externalMessages.direction, "outbound")));
  rec.check(
    "consult_team_replies_without_pausing_ai",
    consultEvts.length === 1 &&
      consultDecisions.length === 1 &&
      afterConsult?.pauseReason === null &&
      consultOutbound.some((m) => m.body.includes("vaga coberta")),
    `evts=${consultEvts.length}:dec=${consultDecisions.length}:pause=${afterConsult?.pauseReason}`,
  );

  const beforeNoReplyOut = consultOutbound.length;
  mode = "no_reply";
  const noReplyTurnId = await admitMsg("q-in-noreply", "Obrigado!");
  const [noReplyTurn] = await db.select().from(deskTurns).where(eq(deskTurns.id, noReplyTurnId));
  const noReplyEvts = await db
    .select()
    .from(domainEvents)
    .where(and(eq(domainEvents.workspaceId, workspaceId), eq(domainEvents.type, DESK_NO_REPLY)));
  const afterNoReplyOut = (
    await db
      .select()
      .from(externalMessages)
      .where(and(eq(externalMessages.conversationId, convId), eq(externalMessages.direction, "outbound")))
  ).length;
  rec.check(
    "no_reply_audited_without_outbound",
    noReplyTurn?.status === "done" &&
      noReplyTurn.outcomeKind === "no_reply:acknowledgment_only" &&
      noReplyEvts.length === 1 &&
      afterNoReplyOut === beforeNoReplyOut,
    `${noReplyTurn?.status}:${noReplyTurn?.outcomeKind}:evts=${noReplyEvts.length}:delta=${afterNoReplyOut - beforeNoReplyOut}`,
  );

  return rec.finish({
    historyCount: historyMsgs.length,
    consultEvents: consultEvts.length,
    noReplyEvents: noReplyEvts.length,
  });
}
