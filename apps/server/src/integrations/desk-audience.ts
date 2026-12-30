import { createHash } from "node:crypto";
import type * as T from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq, gte, lt, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppDeps } from "../context";
import { log } from "../logger";
import {
  checkSharedOrLocal,
  createMemoryRateLimitStore,
  createSlidingWindowLimiter,
  takeSharedOrLocal,
} from "../rate-limit";

const { effectKeys, externalBridges, externalConversations } = schema;
type BridgeRow = typeof externalBridges.$inferSelect;
type ConvRow = typeof externalConversations.$inferSelect;

export const MAX_ALLOWLIST_ENTRIES = 200;
export const MAX_BLOCKLIST_ENTRIES = 500;
export const DEFAULT_OPEN_MAX_MSGS_PER_CONTACT_PER_MIN = 10;
export const MAX_OPEN_MSGS_PER_CONTACT_PER_MIN = 120;
export const DEFAULT_OPEN_MAX_NEW_CONTACTS_PER_DAY = 100;
export const MAX_OPEN_NEW_CONTACTS_PER_DAY = 10_000;

const SENDER_WINDOW_MS = 60_000;
const SENDER_MAX_BUCKETS = 4096;
const SENDER_NAMESPACE = "desk:open:sender";
const CAP_TOOL = "desk.open_contact_cap";
const DAY_MS = 24 * 60 * 60_000;

let memorySenderStore = createMemoryRateLimitStore(SENDER_MAX_BUCKETS);

export const deskOpenPolicyBody = z
  .object({
    maxMessagesPerContactPerMin: z.number().int().min(1).max(MAX_OPEN_MSGS_PER_CONTACT_PER_MIN).optional(),
    maxNewContactsPerDay: z.number().int().min(1).max(MAX_OPEN_NEW_CONTACTS_PER_DAY).optional(),
    pauseOnHumanReply: z.boolean().optional(),
  })
  .strict() satisfies z.ZodType<T.DeskOpenPolicy>;

export type AudienceDenyReason =
  | "invalid_sender"
  | "sender_blocked"
  | "group_chat_not_allowlisted"
  | "sender_not_allowlisted";

export function normAudienceSender(raw: string, preserveCase = false): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (preserveCase) return trimmed;
  const bare = trimmed.replace(/(?::\d+)?@(?:s\.whatsapp\.net|c\.us)$/i, "");
  if (bare.includes("@")) return bare.toLowerCase();
  const digits = bare.replace(/\D/g, "");
  return /^\+?[\d\s().-]+$/.test(bare) && digits.length >= 7 ? digits : bare.toLowerCase();
}

export function normAudienceList(entries?: readonly string[], preserveCase = false): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of entries ?? []) {
    const trimmed = raw.trim();
    const key = normAudienceSender(trimmed, preserveCase);
    if (trimmed && key && !seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out;
}

export function matchesSenderList(list: readonly string[], sender: string, preserveCase = false): boolean {
  const key = normAudienceSender(sender, preserveCase);
  return Boolean(key) && list.some((entry) => normAudienceSender(entry, preserveCase) === key);
}

export function resolveOpenPolicy(config: T.DeskConfig | null | undefined): Required<T.DeskOpenPolicy> {
  const policy = config?.openPolicy;
  return {
    maxMessagesPerContactPerMin:
      policy?.maxMessagesPerContactPerMin ?? DEFAULT_OPEN_MAX_MSGS_PER_CONTACT_PER_MIN,
    maxNewContactsPerDay: policy?.maxNewContactsPerDay ?? DEFAULT_OPEN_MAX_NEW_CONTACTS_PER_DAY,
    pauseOnHumanReply: policy?.pauseOnHumanReply ?? true,
  };
}

export function shouldPauseOnHumanReply(bridge: Pick<BridgeRow, "audienceMode" | "deskConfig">): boolean {
  return bridge.deskConfig?.openPolicy?.pauseOnHumanReply ?? bridge.audienceMode === "open";
}

export function evaluateAudienceGate(
  bridge: Pick<BridgeRow, "audienceMode" | "allowlistJson" | "blocklistJson" | "provider">,
  target: string,
  isGroup: boolean,
): { ok: true } | { ok: false; reason: AudienceDenyReason } {
  const preserveCase = bridge.provider === "plugin_adapter";
  if (!normAudienceSender(target, preserveCase)) return { ok: false, reason: "invalid_sender" };
  if (matchesSenderList(bridge.blocklistJson, target, preserveCase)) {
    return { ok: false, reason: "sender_blocked" };
  }
  if (bridge.audienceMode === "open" && !isGroup) return { ok: true };
  if (matchesSenderList(bridge.allowlistJson, target, preserveCase)) return { ok: true };
  return { ok: false, reason: isGroup ? "group_chat_not_allowlisted" : "sender_not_allowlisted" };
}

export function resetDeskAudienceLimitersForTest(): void {
  memorySenderStore = createMemoryRateLimitStore(SENDER_MAX_BUCKETS);
}

export async function checkOpenSenderRateLimit(
  deps: Pick<AppDeps, "now" | "rateLimitStore">,
  bridge: Pick<BridgeRow, "id" | "audienceMode" | "deskConfig">,
  target: string,
  opts?: { preserveCase?: boolean; take?: boolean },
): Promise<{ ok: true } | { ok: false; reason: "sender_rate_limited"; retryAfterSeconds: number }> {
  if (bridge.audienceMode !== "open") return { ok: true };
  const normTarget = normAudienceSender(target, opts?.preserveCase);
  if (!normTarget) return { ok: false, reason: "sender_rate_limited", retryAfterSeconds: 60 };
  const config = {
    max: resolveOpenPolicy(bridge.deskConfig).maxMessagesPerContactPerMin,
    windowMs: SENDER_WINDOW_MS,
    maxBuckets: SENDER_MAX_BUCKETS,
  };
  const key = `${bridge.id}:${normTarget}`;
  const nowMs = deps.now().getTime();
  const local = createSlidingWindowLimiter(config, memorySenderStore);
  const verdict =
    opts?.take === false
      ? await checkSharedOrLocal(deps.rateLimitStore, local, config, SENDER_NAMESPACE, key, nowMs)
      : await takeSharedOrLocal(deps.rateLimitStore, local, config, SENDER_NAMESPACE, key, nowMs);
  return verdict.ok
    ? { ok: true }
    : { ok: false, reason: "sender_rate_limited", retryAfterSeconds: verdict.retryAfterSeconds };
}

export async function takeOpenSenderRateLimitWithCount(
  deps: Pick<AppDeps, "now" | "rateLimitStore">,
  bridge: Pick<BridgeRow, "id" | "audienceMode" | "deskConfig">,
  target: string,
  opts?: { preserveCase?: boolean; idempotencyKey?: string },
): Promise<
  | { ok: true; count?: number }
  | { ok: false; reason: "sender_rate_limited"; retryAfterSeconds: number; count?: number }
> {
  if (bridge.audienceMode !== "open") return { ok: true, count: 0 };
  const normTarget = normAudienceSender(target, opts?.preserveCase);
  if (!normTarget) return { ok: false, reason: "sender_rate_limited", retryAfterSeconds: 60 };
  const config = {
    max: resolveOpenPolicy(bridge.deskConfig).maxMessagesPerContactPerMin,
    windowMs: SENDER_WINDOW_MS,
    maxBuckets: SENDER_MAX_BUCKETS,
  };
  const key = `${bridge.id}:${normTarget}`;
  const nowMs = deps.now().getTime();
  if (!deps.rateLimitStore) {
    const verdict = memorySenderStore.takeWithCount
      ? memorySenderStore.takeWithCount(key, nowMs, config, opts?.idempotencyKey)
      : memorySenderStore.take(key, nowMs, config);
    const count = "count" in verdict && typeof verdict.count === "number" ? verdict.count : undefined;
    return verdict.ok
      ? { ok: true, ...(count !== undefined ? { count } : {}) }
      : {
          ok: false,
          reason: "sender_rate_limited",
          retryAfterSeconds: verdict.retryAfterSeconds,
          ...(count !== undefined ? { count } : {}),
        };
  }
  try {
    const namespacedKey = `${SENDER_NAMESPACE}:${key}`;
    const verdict = deps.rateLimitStore.takeWithCount
      ? await deps.rateLimitStore.takeWithCount(namespacedKey, nowMs, config, opts?.idempotencyKey)
      : await deps.rateLimitStore.take(namespacedKey, nowMs, config);
    const count = "count" in verdict && typeof verdict.count === "number" ? verdict.count : undefined;
    return verdict.ok
      ? { ok: true, ...(count !== undefined ? { count } : {}) }
      : {
          ok: false,
          reason: "sender_rate_limited",
          retryAfterSeconds: verdict.retryAfterSeconds,
          ...(count !== undefined ? { count } : {}),
        };
  } catch (err) {
    log.warn("rate_limit.store_error", { op: "take", namespace: SENDER_NAMESPACE, err });
    return { ok: false, reason: "sender_rate_limited", retryAfterSeconds: 60 };
  }
}

export async function checkOpenDailyContactCapInTx(
  tx: Db,
  bridge: Pick<BridgeRow, "id" | "workspaceId" | "destinationEpoch" | "audienceMode" | "deskConfig">,
  conv: Pick<ConvRow, "id" | "createdAt">,
  now: Date,
): Promise<{ ok: true } | { ok: false; reason: "daily_new_contacts_capped" }> {
  if (bridge.audienceMode !== "open") return { ok: true };
  const scopeId = JSON.stringify([bridge.workspaceId, bridge.id, bridge.destinationEpoch]);
  const since = new Date(now.getTime() - DAY_MS);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`desk-open-cap:${scopeId}`}, 0))`);
  const [candidate] = await tx
    .select({
      id: externalConversations.id,
      platform: externalConversations.platform,
      contactHandle: externalConversations.contactHandle,
      createdAt: externalConversations.createdAt,
    })
    .from(externalConversations)
    .where(
      and(
        eq(externalConversations.id, conv.id),
        eq(externalConversations.workspaceId, bridge.workspaceId),
        eq(externalConversations.bridgeId, bridge.id),
        eq(externalConversations.destinationEpoch, bridge.destinationEpoch),
      ),
    )
    .limit(1);
  if (!candidate) return { ok: false, reason: "daily_new_contacts_capped" };
  const preserveCase = candidate.platform === "plugin";
  const contactKey = normAudienceSender(candidate.contactHandle, preserveCase);
  if (!contactKey) return { ok: false, reason: "daily_new_contacts_capped" };
  if (candidate.createdAt < since) return { ok: true };
  const admissionKey = `desk:open_cap:${createHash("sha256")
    .update(JSON.stringify([bridge.workspaceId, bridge.id, bridge.destinationEpoch, contactKey]))
    .digest("hex")}`;
  const [admitted] = await tx
    .select({ key: effectKeys.key })
    .from(effectKeys)
    .where(
      and(
        eq(effectKeys.key, admissionKey),
        eq(effectKeys.workspaceId, bridge.workspaceId),
        eq(effectKeys.tool, CAP_TOOL),
        eq(effectKeys.runId, scopeId),
      ),
    )
    .limit(1);
  if (admitted) return { ok: true };
  const bareExpr = sql`regexp_replace(btrim(${externalConversations.contactHandle}, E' \\t\\r\\n'), '(:[0-9]+)?@(s\\.whatsapp\\.net|c\\.us)$', '', 'i')`;
  const sameContact = preserveCase
    ? sql`btrim(${externalConversations.contactHandle}, E' \\t\\r\\n') = ${contactKey}`
    : /^\d{7,}$/.test(contactKey)
      ? sql`${bareExpr} !~ '@' and ${bareExpr} ~ '^\\+?[0-9[:space:]().-]+$' and regexp_replace(${bareExpr}, '[^0-9]', '', 'g') = ${contactKey}`
      : sql`lower(${bareExpr}) = ${contactKey}`;
  const [established] = await tx
    .select({ id: externalConversations.id })
    .from(externalConversations)
    .where(
      and(
        eq(externalConversations.workspaceId, bridge.workspaceId),
        eq(externalConversations.bridgeId, bridge.id),
        eq(externalConversations.destinationEpoch, bridge.destinationEpoch),
        lt(externalConversations.createdAt, since),
        sameContact,
      ),
    )
    .limit(1);
  if (established) return { ok: true };
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(effectKeys)
    .where(
      and(
        eq(effectKeys.workspaceId, bridge.workspaceId),
        eq(effectKeys.tool, CAP_TOOL),
        eq(effectKeys.runId, scopeId),
        gte(effectKeys.createdAt, since),
      ),
    );
  const max = resolveOpenPolicy(bridge.deskConfig).maxNewContactsPerDay;
  if (!row || row.count >= max) return { ok: false, reason: "daily_new_contacts_capped" };
  await tx
    .insert(effectKeys)
    .values({
      key: admissionKey,
      workspaceId: bridge.workspaceId,
      tool: CAP_TOOL,
      runId: scopeId,
      status: "done",
      createdAt: now,
    })
    .onConflictDoNothing();
  return { ok: true };
}

export async function checkOpenDailyContactCap(
  db: Db,
  bridge: Pick<BridgeRow, "id" | "workspaceId" | "destinationEpoch" | "audienceMode" | "deskConfig">,
  conv: Pick<ConvRow, "id" | "createdAt">,
  now: Date,
): Promise<{ ok: true } | { ok: false; reason: "daily_new_contacts_capped" }> {
  if (bridge.audienceMode !== "open") return { ok: true };
  return db.transaction((tx) => checkOpenDailyContactCapInTx(tx as unknown as Db, bridge, conv, now));
}
