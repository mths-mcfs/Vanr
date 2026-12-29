import type * as T from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq, gte, lt, lte, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppDeps } from "../context";
import {
  checkSharedOrLocal,
  createMemoryRateLimitStore,
  createSlidingWindowLimiter,
  takeSharedOrLocal,
} from "../rate-limit";

const { externalBridges, externalConversations } = schema;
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
  const bare = trimmed.replace(/@(?:s\.whatsapp\.net|c\.us)$/i, "");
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

export async function checkOpenDailyContactCap(
  db: Db,
  bridge: Pick<BridgeRow, "id" | "workspaceId" | "destinationEpoch" | "audienceMode" | "deskConfig">,
  conv: Pick<ConvRow, "id" | "createdAt">,
  now: Date,
): Promise<{ ok: true } | { ok: false; reason: "daily_new_contacts_capped" }> {
  if (bridge.audienceMode !== "open") return { ok: true };
  const since = new Date(now.getTime() - DAY_MS);
  if (conv.createdAt < since) return { ok: true };
  const [row] = await db
    .select({ rank: sql<number>`count(*)::int` })
    .from(externalConversations)
    .where(
      and(
        eq(externalConversations.workspaceId, bridge.workspaceId),
        eq(externalConversations.bridgeId, bridge.id),
        eq(externalConversations.destinationEpoch, bridge.destinationEpoch),
        gte(externalConversations.createdAt, since),
        or(
          lt(externalConversations.createdAt, conv.createdAt),
          and(eq(externalConversations.createdAt, conv.createdAt), lte(externalConversations.id, conv.id)),
        ),
      ),
    );
  const max = resolveOpenPolicy(bridge.deskConfig).maxNewContactsPerDay;
  return row !== undefined && row.rank <= max
    ? { ok: true }
    : { ok: false, reason: "daily_new_contacts_capped" };
}
