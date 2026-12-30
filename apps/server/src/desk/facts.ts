import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { DESK_HISTORY_EXCLUDED_DELIVERY_STATUSES, deskHistoryOutboundVisibleSql } from "./context";
import {
  type DeskConversationFacts,
  extractAskedQuestions,
  normalizeDeskFactKey,
  normalizeFactStorageKey,
} from "./facts-extract";

export * from "./facts-extract";

const { deskFacts, domainEvents, externalMessages } = schema;

export type DeskFactRow = typeof deskFacts.$inferSelect;
type DeskFactKind = DeskFactRow["kind"];
type DeskFactStatus = DeskFactRow["status"];

export async function upsertDeskFactInTx(
  tx: Db,
  input: {
    workspaceId: string;
    bridgeId: string;
    conversationId: string;
    destinationEpoch: number;
    kind: DeskFactKind;
    factKey: string;
    valueText: string;
    status?: DeskFactStatus;
    sourceMessageId?: string | null;
    sourceTurnId?: string | null;
    askedCount?: number;
  },
): Promise<DeskFactRow> {
  const factKey = normalizeFactStorageKey(input.factKey);
  if (!factKey) throw new Error("Desk fact key cannot be empty");
  const status = input.status ?? "active";
  const askedCount = Math.max(0, Math.trunc(input.askedCount ?? (input.kind === "asked_question" ? 1 : 0)));
  const values = {
    id: newId("dfx"),
    workspaceId: input.workspaceId,
    bridgeId: input.bridgeId,
    conversationId: input.conversationId,
    destinationEpoch: input.destinationEpoch,
    kind: input.kind,
    factKey,
    valueText: input.valueText,
    status,
    sourceMessageId: input.sourceMessageId ?? null,
    sourceTurnId: input.sourceTurnId ?? null,
    askedCount,
    createdAt: sql`clock_timestamp()`,
    updatedAt: sql`clock_timestamp()`,
  };
  const [row] =
    status === "active"
      ? await tx
          .insert(deskFacts)
          .values(values)
          .onConflictDoUpdate({
            target: [deskFacts.workspaceId, deskFacts.conversationId, deskFacts.kind, deskFacts.factKey],
            targetWhere: sql`${deskFacts.status} = 'active'`,
            set: {
              valueText: sql`EXCLUDED.value_text`,
              sourceMessageId: sql`CASE WHEN EXCLUDED.source_message_id IS NOT NULL OR EXCLUDED.source_turn_id IS NOT NULL THEN EXCLUDED.source_message_id ELSE ${deskFacts.sourceMessageId} END`,
              sourceTurnId: sql`CASE WHEN EXCLUDED.source_message_id IS NOT NULL OR EXCLUDED.source_turn_id IS NOT NULL THEN EXCLUDED.source_turn_id ELSE ${deskFacts.sourceTurnId} END`,
              askedCount: sql`CASE WHEN ${deskFacts.kind} = 'asked_question' THEN ${deskFacts.askedCount} + GREATEST(1, EXCLUDED.asked_count) ELSE ${deskFacts.askedCount} END`,
              updatedAt: sql`clock_timestamp()`,
            },
          })
          .returning()
      : await tx.insert(deskFacts).values(values).returning();
  if (!row)
    throw new Error(status === "active" ? "Failed to upsert desk fact" : "Failed to insert desk fact");
  return row;
}

export async function recordLeadFieldsAsFactsInTx(
  tx: Db,
  input: {
    workspaceId: string;
    bridgeId: string;
    conversationId: string;
    destinationEpoch: number;
    fields: Readonly<Record<string, string>>;
    sourceMessageId?: string | null;
    sourceTurnId?: string | null;
  },
): Promise<DeskFactRow[]> {
  const saved: DeskFactRow[] = [];
  const answeredKeys: string[] = [];
  for (const [rawKey, rawValue] of Object.entries(input.fields)) {
    const key = normalizeDeskFactKey(rawKey);
    const value = rawValue.trim();
    if (!key || !value) continue;
    const row = await upsertDeskFactInTx(tx, {
      workspaceId: input.workspaceId,
      bridgeId: input.bridgeId,
      conversationId: input.conversationId,
      destinationEpoch: input.destinationEpoch,
      kind: "lead_field",
      factKey: key,
      valueText: value,
      status: "active",
      askedCount: 0,
      sourceMessageId: input.sourceMessageId ?? null,
      sourceTurnId: input.sourceTurnId ?? null,
    });
    saved.push(row);
    answeredKeys.push(row.factKey);
  }
  if (answeredKeys.length > 0) {
    await tx
      .update(deskFacts)
      .set({ status: "answered", updatedAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(deskFacts.workspaceId, input.workspaceId),
          eq(deskFacts.conversationId, input.conversationId),
          eq(deskFacts.kind, "asked_question"),
          eq(deskFacts.status, "active"),
          inArray(deskFacts.factKey, answeredKeys),
        ),
      );
  }
  return saved;
}

export async function recordOutboundAskedQuestionsInTx(
  tx: Db,
  input: {
    workspaceId: string;
    bridgeId: string;
    conversationId: string;
    destinationEpoch: number;
    body: string;
    sourceMessageId?: string | null;
    sourceTurnId?: string | null;
    extraKeys?: readonly string[];
  },
): Promise<DeskFactRow[]> {
  const questions = extractAskedQuestions(input.body, input.extraKeys);
  const out: DeskFactRow[] = [];
  for (const q of questions) {
    out.push(
      await upsertDeskFactInTx(tx, {
        workspaceId: input.workspaceId,
        bridgeId: input.bridgeId,
        conversationId: input.conversationId,
        destinationEpoch: input.destinationEpoch,
        kind: "asked_question",
        factKey: q.factKey,
        valueText: q.valueText,
        status: "active",
        askedCount: 1,
        sourceMessageId: input.sourceMessageId ?? null,
        sourceTurnId: input.sourceTurnId ?? null,
      }),
    );
  }
  return out;
}

export async function loadConversationDeskFacts(
  db: Db,
  workspaceId: string,
  conversationId: string,
): Promise<DeskConversationFacts> {
  const [factRows, legacyRows] = await Promise.all([
    db
      .select({
        fact: deskFacts,
        sourceDeliveryStatus: externalMessages.deliveryStatus,
      })
      .from(deskFacts)
      .leftJoin(
        externalMessages,
        and(
          eq(externalMessages.workspaceId, deskFacts.workspaceId),
          eq(externalMessages.conversationId, deskFacts.conversationId),
          eq(externalMessages.id, deskFacts.sourceMessageId),
        ),
      )
      .where(
        and(
          eq(deskFacts.workspaceId, workspaceId),
          eq(deskFacts.conversationId, conversationId),
          inArray(deskFacts.status, ["active", "answered"]),
        ),
      )
      .orderBy(asc(deskFacts.updatedAt), asc(deskFacts.id)),
    db
      .select({ payload: domainEvents.payload })
      .from(domainEvents)
      .where(
        and(
          eq(domainEvents.workspaceId, workspaceId),
          eq(domainEvents.type, "desk.lead_captured"),
          eq(domainEvents.subjectKind, "desk_conversation"),
          eq(domainEvents.subjectId, conversationId),
        ),
      )
      .orderBy(asc(domainEvents.occurredAt), asc(domainEvents.id)),
  ]);

  const legacyLeadFields: Record<string, string> = {};
  for (const row of legacyRows) {
    const fields = row.payload.fields;
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) continue;
    for (const [rawKey, rawValue] of Object.entries(fields)) {
      if (typeof rawValue !== "string") continue;
      const key = normalizeDeskFactKey(rawKey);
      const value = rawValue.trim();
      if (key && value) legacyLeadFields[key] = value;
    }
  }

  const excludedStatuses = new Set<string>(DESK_HISTORY_EXCLUDED_DELIVERY_STATUSES);
  const factLeadFields: Record<string, string> = {};
  const preferences: DeskConversationFacts["preferences"] = [];
  const constraints: DeskConversationFacts["constraints"] = [];
  const askedQuestions: DeskConversationFacts["askedQuestions"] = [];
  const excludedAskedRows: DeskFactRow[] = [];

  for (const { fact: row, sourceDeliveryStatus } of factRows) {
    if (row.kind === "lead_field" && row.status === "active") {
      const key = normalizeDeskFactKey(row.factKey);
      if (key) factLeadFields[key] = row.valueText;
    } else if (row.kind === "preference" && row.status === "active") {
      preferences.push({
        key: row.factKey,
        value: row.valueText,
        sourceMessageId: row.sourceMessageId,
        sourceTurnId: row.sourceTurnId,
      });
    } else if (row.kind === "constraint" && row.status === "active") {
      constraints.push({
        key: row.factKey,
        value: row.valueText,
        sourceMessageId: row.sourceMessageId,
        sourceTurnId: row.sourceTurnId,
      });
    } else if (row.kind === "asked_question") {
      const undelivered =
        row.sourceMessageId !== null &&
        sourceDeliveryStatus !== null &&
        excludedStatuses.has(sourceDeliveryStatus);
      if (undelivered) {
        excludedAskedRows.push(row);
        continue;
      }
      askedQuestions.push({
        key: row.factKey,
        question: row.valueText,
        status: row.status === "answered" ? "answered" : "active",
        askedCount: row.askedCount,
        sourceMessageId: row.sourceMessageId,
        sourceTurnId: row.sourceTurnId,
        updatedAt: row.updatedAt,
      });
    }
  }

  const leadFields = { ...legacyLeadFields, ...factLeadFields };

  if (excludedAskedRows.length > 0) {
    const visibleOutbound = await db
      .select({
        id: externalMessages.id,
        body: externalMessages.body,
        createdAt: externalMessages.createdAt,
      })
      .from(externalMessages)
      .where(
        and(
          eq(externalMessages.workspaceId, workspaceId),
          eq(externalMessages.conversationId, conversationId),
          deskHistoryOutboundVisibleSql(),
        ),
      )
      .orderBy(asc(externalMessages.createdAt), asc(externalMessages.id));

    const knownKeys = [
      ...new Set([
        ...Object.keys(leadFields),
        ...preferences.map((p) => p.key),
        ...constraints.map((c) => c.key),
        ...excludedAskedRows.map((r) => r.factKey).filter((k) => !k.startsWith("q:")),
      ]),
    ];

    const visibleByKey = new Map<
      string,
      { question: string; askedCount: number; sourceMessageId: string; updatedAt: Date }
    >();
    for (const msg of visibleOutbound) {
      for (const q of extractAskedQuestions(msg.body, knownKeys)) {
        const prev = visibleByKey.get(q.factKey);
        visibleByKey.set(q.factKey, {
          question: q.valueText,
          askedCount: (prev?.askedCount ?? 0) + 1,
          sourceMessageId: msg.id,
          updatedAt: msg.createdAt,
        });
      }
    }

    for (const row of excludedAskedRows) {
      const visible = visibleByKey.get(row.factKey);
      if (!visible) continue;
      askedQuestions.push({
        key: row.factKey,
        question: visible.question,
        status: row.status === "answered" ? "answered" : "active",
        askedCount: visible.askedCount,
        sourceMessageId: visible.sourceMessageId,
        sourceTurnId: null,
        updatedAt: visible.updatedAt,
      });
    }
  }

  return {
    leadFields,
    preferences,
    constraints,
    askedQuestions,
  };
}

export async function loadDeskKnownLeadFields(
  db: Db,
  input: { workspaceId: string; conversationId: string },
): Promise<Record<string, string>> {
  return (await loadConversationDeskFacts(db, input.workspaceId, input.conversationId)).leadFields;
}
