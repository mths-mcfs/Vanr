import type * as T from "@vanr/contract";
import { can } from "@vanr/contract";
import {
  type Destination,
  type GateCall,
  type GateDecision,
  gate,
  type Preview,
  type RiskFlag,
  RiskTracker,
  type RunRisk,
} from "@vanr/core/effects";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq } from "drizzle-orm";
import type { AppDeps } from "../context";
import { badRequest, conflict } from "../http";
import { assertDeskProvider } from "../integrations/desk-bridges";
import { activeImapConn } from "../integrations/desk-email";
import { requireActiveDeskPlugin } from "../plugins/desk-adapter";
import { canAccessDeskConversation } from "./access";
import { classifyDeskSource, type DeskSourceInput, deskSourceRiskReasons } from "./context";

const {
  decisionItems,
  effectKeys,
  externalBridges: bridges,
  externalConversations: convs,
  members,
  sectorMembers,
} = schema;

export const DESK_SEND_MESSAGE_TOOL = "desk.send_message";
export const DESK_EFFECT_APPROVAL_SUBKIND = "desk_effect_approval";

const RISK_FLAG_ORDER = ["A", "B", "C"] as const satisfies readonly RiskFlag[];
const RETURN_KEYS = ["deskReturnMessage", "returnMessage", "customerMessage"] as const;

export type DeskSendOrigin = "customer" | "process";

export type DeskEffectSource =
  | DeskSourceInput
  | {
      kind: "policy_official";
      official?: boolean;
      publishable?: boolean;
      restrictedAccess?: boolean;
      resourceId?: string;
    }
  | {
      kind: "faq_external_official";
      official?: boolean;
      docKind?: T.WikiDocKind | string;
      publishable?: boolean;
      restrictedAccess?: boolean;
      resourceId?: string;
    }
  | { kind: "process_step_private"; resourceId?: string };

export interface DeskEffectSourceClassification {
  kind: string;
  classification: "published" | "private";
  raisesFlagB: boolean;
  resourceId?: string;
}

export interface DeskSendCanonicalPayload {
  workspaceId: string;
  conversationId: string;
  bridgeId: string;
  destinationEpoch: number;
  bindingRevision: number;
  externalKey: string;
  target: string;
  origin: DeskSendOrigin;
  effectKey: string;
  body: string;
  attachments: T.DeskAttachment[];
}

export interface SendDeskMessageEffectInput {
  workspaceId: string;
  conversationId: string;
  effectKey: string;
  origin: DeskSendOrigin;
  body: string;
  attachments?: T.DeskAttachment[];
  sources?: readonly (DeskEffectSource | null | undefined)[];
  provenances?: readonly (T.DeskSourceProvenance | null | undefined)[];
  risk?: DeskRiskSession | RunRisk;
  expectedBridgeId?: string;
  expectedDestinationEpoch?: number;
  expectedBindingRevision?: number;
  expectedExternalKey?: string;
  requestedTarget?: string;
  processRunId?: string | null;
  originSectorId?: string | null;
  intentId?: string | null;
  turnId?: string | null;
  senderName?: string | null;
  approval?: { decisionId: string; approvedHash: string; approverUserId: string };
}

export interface SendDeskMessageEffectOpts {
  dispatch?: (deps: AppDeps, messageId: string) => Promise<boolean>;
}

export type SendDeskMessageEffectResult =
  | {
      kind: "sent";
      deduplicated: boolean;
      messageId: string;
      effectKey: string;
      payloadHash: string;
      flags: RiskFlag[];
      effect: T.EffectClass;
    }
  | {
      kind: "approval_required";
      decisionId: string;
      queued: boolean;
      effectKey: string;
      payloadHash: string;
      reason: T.GateReason;
      flags: RiskFlag[];
      effect: T.EffectClass;
      preview: Preview;
    }
  | {
      kind: "denied";
      reason: string;
      gateReason: T.GateReason;
      flags: RiskFlag[];
      effect: T.EffectClass;
      notifiedHuman: boolean;
    };

export type DenyMeta = {
  conversationExists: boolean;
  bridgeId: string | null;
  sectorId: string | null;
  contactLabel: string | null;
};

export type TxResult =
  | {
      kind: "sent";
      deduplicated: boolean;
      messageId: string;
      payloadHash: string;
      flags: RiskFlag[];
      conversationId: string;
      bridgeId: string;
    }
  | {
      kind: "needs_approval";
      decision: Extract<GateDecision, { kind: "ask" }>;
      destination: Extract<Destination, { kind: "external" }>;
      payload: DeskSendCanonicalPayload;
      bridgeId: string;
      sectorId: string | null;
      conversationId: string;
      contactLabel: string;
    }
  | {
      kind: "existing_pending";
      pending: Extract<StoredDeskEffect, { kind: "pending" }>;
      destination: Extract<Destination, { kind: "external" }>;
      payload: DeskSendCanonicalPayload;
      bridgeId: string;
      sectorId: string | null;
      conversationId: string;
      contactLabel: string;
    }
  | ({
      kind: "denied";
      reason: string;
      gateReason: T.GateReason;
      flags: RiskFlag[];
      alreadyBlocked?: boolean;
    } & DenyMeta);

const isObj = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

export const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

export const intVal = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isInteger(v) ? v : undefined;

export const gateFlags = (risk: RunRisk): RiskFlag[] =>
  RISK_FLAG_ORDER.filter((f) => f === "C" || risk.flags.has(f));

const cls = (kind: string, pub: boolean, resourceId?: string): DeskEffectSourceClassification => ({
  kind,
  classification: pub ? "published" : "private",
  raisesFlagB: !pub,
  ...(resourceId ? { resourceId } : {}),
});

export function classifyDeskEffectSource(
  source: DeskEffectSource | null | undefined,
): DeskEffectSourceClassification {
  if (!source) return cls("unknown", false);
  if (source.kind === "policy_official") {
    return cls(
      source.kind,
      source.official === true && source.publishable === true && source.restrictedAccess === false,
      source.resourceId,
    );
  }
  if (source.kind === "faq_external_official" && source.docKind === "policy") {
    return cls(
      source.kind,
      source.official === true &&
        "publishable" in source &&
        source.publishable === true &&
        source.restrictedAccess === false,
      source.resourceId,
    );
  }
  if (source.kind === "process_step_private") return cls(source.kind, false, source.resourceId);
  return classifyDeskSource(source);
}

export function deskEffectStorageKey(workspaceId: string, conversationId: string, effectKey: string): string {
  const normalized = typeof effectKey === "string" ? effectKey.trim() : "";
  if (!normalized || normalized.includes("\0")) throw badRequest("effectKey is required");
  return `${DESK_SEND_MESSAGE_TOOL}:${encodeURIComponent(workspaceId)}:${encodeURIComponent(conversationId)}:${normalized}`;
}

export function deskIntentReturnEffectKey(intentId: string): string {
  return `desk-intent:${intentId}:return`;
}

export class DeskRiskSession {
  private readonly tracker = new RiskTracker();

  constructor(opts: {
    origin: DeskSendOrigin;
    conversationId: string;
    untrusted?: boolean;
    sourceLabel?: string;
  }) {
    if (opts.origin === "customer" || opts.untrusted !== false) {
      this.tracker.raise({
        flag: "A",
        source: opts.sourceLabel?.trim() || `desk:${opts.origin}:${opts.conversationId}`,
      });
    }
  }

  get flags(): readonly RiskFlag[] {
    return RISK_FLAG_ORDER.filter((f) => this.tracker.flags.has(f));
  }

  get reasons(): readonly T.RiskReason[] {
    return this.tracker.reasons.map((r) => ({ ...r }));
  }

  hasFlag(flag: RiskFlag): boolean {
    return this.tracker.flags.has(flag);
  }

  recordSource(source: DeskEffectSource | null | undefined): DeskEffectSourceClassification {
    const classified = classifyDeskEffectSource(source);
    if (classified.raisesFlagB) {
      this.tracker.raise({
        flag: "B",
        source: classified.resourceId ? `${classified.kind}:${classified.resourceId}` : classified.kind,
      });
    }
    return classified;
  }

  recordSources(sources: readonly (DeskEffectSource | null | undefined)[]): DeskEffectSourceClassification[] {
    return sources.map((s) => this.recordSource(s));
  }

  recordProvenance(provenance: T.DeskSourceProvenance | null | undefined): void {
    if (!provenance) {
      this.tracker.raise({ flag: "B", source: "unknown" });
      return;
    }
    for (const reason of deskSourceRiskReasons(provenance)) this.tracker.raise(reason);
  }

  raisePrivate(source: string): void {
    this.tracker.raise({ flag: "B", source: source.trim() || "private" });
  }

  snapshot(): RunRisk {
    return { flags: new Set(this.tracker.flags), reasons: this.tracker.reasons.map((r) => ({ ...r })) };
  }
}

export function evaluateDeskSendGate(input: {
  risk: DeskRiskSession | RunRisk;
  destination: Destination;
  payload: DeskSendCanonicalPayload;
  previewTitle?: string;
}): { decision: GateDecision; call: GateCall } {
  const runRisk = input.risk instanceof DeskRiskSession ? input.risk.snapshot() : input.risk;
  const call: GateCall = {
    tool: DESK_SEND_MESSAGE_TOOL,
    effect: "K2",
    destination: input.destination,
    input: input.payload,
    preview: {
      title: input.previewTitle ?? "Send desk message",
      body: input.payload.body,
      recipients: [input.payload.target],
    },
  };
  return { decision: gate(runRisk, call), call };
}

export function buildEffectiveRunRisk(input: SendDeskMessageEffectInput): RunRisk {
  const session = new DeskRiskSession({
    origin: input.origin,
    conversationId: input.conversationId,
    untrusted: true,
  });
  session.recordSources(input.sources ?? []);
  for (const p of input.provenances ?? []) session.recordProvenance(p);
  const merged = new RiskTracker(session.reasons);
  if (input.risk) {
    const snap = input.risk instanceof DeskRiskSession ? input.risk.snapshot() : input.risk;
    for (const r of snap.reasons) merged.raise({ flag: r.flag, source: r.source });
    for (const f of snap.flags) if (!merged.flags.has(f)) merged.raise({ flag: f, source: "inherited" });
  }
  return { flags: new Set(merged.flags), reasons: merged.reasons.map((r) => ({ ...r })) };
}

export type StoredDeskEffect =
  | { kind: "done"; messageId: string; payloadHash: string; flags: RiskFlag[] | null }
  | {
      kind: "pending";
      decisionId: string | null;
      payloadHash: string;
      flags: RiskFlag[];
      reason: T.GateReason;
      preview: Preview;
    }
  | {
      kind: "blocked";
      decisionId: string | null;
      payloadHash: string;
      reason: string;
      flags: RiskFlag[];
    };

export const denyResult = (reason: string, flags: RiskFlag[]): SendDeskMessageEffectResult => ({
  kind: "denied",
  reason,
  gateReason: "rule_of_two",
  flags,
  effect: "K2",
  notifiedHuman: false,
});

export async function readEffectState(
  db: Db,
  workspaceId: string,
  storageKey: string,
): Promise<StoredDeskEffect | null> {
  const [row] = await db
    .select({
      workspaceId: effectKeys.workspaceId,
      tool: effectKeys.tool,
      status: effectKeys.status,
      output: effectKeys.output,
    })
    .from(effectKeys)
    .where(eq(effectKeys.key, storageKey))
    .limit(1);
  if (!row) return null;
  if (row.workspaceId !== workspaceId || row.tool !== DESK_SEND_MESSAGE_TOOL) {
    throw conflict("effect.key_conflict", "Effect key belongs to another record");
  }
  if (!row.output) {
    throw conflict("effect.key_conflict", "Effect key already exists");
  }
  let p: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(row.output.content);
    if (!isObj(parsed)) throw new Error("invalid effect payload");
    p = parsed;
  } catch {
    throw conflict("effect.key_conflict", "Effect key already exists");
  }
  const flags = Array.isArray(p.flags)
    ? p.flags.filter((f): f is RiskFlag => f === "A" || f === "B" || f === "C")
    : [];
  if (row.status === "failed") {
    const validDecisionId =
      p.decisionId === null || (typeof p.decisionId === "string" && p.decisionId.trim() !== "");
    if (
      !row.output.isError ||
      p.state !== "blocked_after_approval" ||
      !validDecisionId ||
      typeof p.payloadHash !== "string" ||
      typeof p.reason !== "string" ||
      !p.reason.trim()
    ) {
      throw conflict("effect.key_conflict", "Effect key already exists");
    }
    return {
      kind: "blocked",
      decisionId: typeof p.decisionId === "string" ? p.decisionId : null,
      payloadHash: p.payloadHash,
      reason: p.reason,
      flags: flags.length ? flags : ["A", "B", "C"],
    };
  }
  if (row.output.isError) {
    throw conflict("effect.key_conflict", "Effect key already exists");
  }
  if (row.status === "done") {
    if (typeof p.messageId !== "string" || !p.messageId.trim()) {
      throw conflict("effect.key_conflict", "Effect key already exists");
    }
    return {
      kind: "done",
      messageId: p.messageId,
      payloadHash: typeof p.payloadHash === "string" ? p.payloadHash : "",
      flags: flags.length ? flags : null,
    };
  }
  if (row.status === "pending") {
    const previewObj = p.preview;
    const validDecisionId =
      p.decisionId === null || (typeof p.decisionId === "string" && p.decisionId.trim() !== "");
    if (
      p.state !== "pending_approval" ||
      !validDecisionId ||
      typeof p.payloadHash !== "string" ||
      !p.payloadHash.trim() ||
      !isObj(previewObj) ||
      typeof previewObj.title !== "string"
    ) {
      throw conflict("effect.key_conflict", "Effect key already exists");
    }
    const reason = (typeof p.reason === "string" ? p.reason : "rule_of_two") as T.GateReason;
    return {
      kind: "pending",
      decisionId: typeof p.decisionId === "string" ? p.decisionId : null,
      payloadHash: p.payloadHash,
      flags: flags.length ? flags : ["A", "B", "C"],
      reason,
      preview: {
        title: previewObj.title,
        ...(typeof previewObj.body === "string" ? { body: previewObj.body } : {}),
        ...(Array.isArray(previewObj.recipients)
          ? { recipients: previewObj.recipients.filter((r): r is string => typeof r === "string") }
          : {}),
        ...(Array.isArray(previewObj.links)
          ? { links: previewObj.links.filter((l): l is string => typeof l === "string") }
          : {}),
      },
    };
  }
  throw conflict("effect.key_conflict", "Effect key already exists");
}

export async function checkBridgeAvailable(
  tx: Db,
  workspaceId: string,
  b: typeof bridges.$inferSelect | undefined,
): Promise<string | null> {
  if (!b) return null;
  if (!b.enabled) return "bridge_paused";
  try {
    assertDeskProvider(b.platform, b.provider);
  } catch {
    return "invalid_provider";
  }
  if (b.provider === "email_imap" && !(await activeImapConn(tx, workspaceId, b.mailConnectionId, true))) {
    return "mail_connection_unavailable";
  }
  if (b.provider === "plugin_adapter") {
    try {
      await requireActiveDeskPlugin(tx, workspaceId, b.pluginInstallationId, { lock: "share" });
    } catch {
      return "plugin_unavailable";
    }
  }
  return null;
}

export async function canApproveInTx(
  tx: Db,
  workspaceId: string,
  userId: string,
  conv: Pick<typeof convs.$inferSelect, "workspaceId" | "bridgeId" | "assignedUserId">,
  bridge: Pick<typeof bridges.$inferSelect, "workspaceId" | "id" | "sectorId">,
  lockedSectorId: string | null,
): Promise<boolean> {
  if (
    !(await canAccessDeskConversation(tx, { workspaceId, userId }, conv, bridge, {
      lock: "share",
      lockedSectorId,
    }))
  ) {
    return false;
  }
  const [m] = await tx
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, userId)))
    .limit(1)
    .for("share");
  if (!m) return false;
  if (can(m.role, "configure")) return true;
  if (!bridge.sectorId || lockedSectorId !== bridge.sectorId) return false;
  const [sm] = await tx
    .select({ role: sectorMembers.role })
    .from(sectorMembers)
    .where(
      and(
        eq(sectorMembers.workspaceId, workspaceId),
        eq(sectorMembers.sectorId, bridge.sectorId),
        eq(sectorMembers.userId, userId),
      ),
    )
    .limit(1)
    .for("share");
  return sm?.role === "lead";
}

export async function loadApprovalCheck(deps: AppDeps, input: SendDeskMessageEffectInput) {
  if (!input.approval) return { ok: true as const };
  const decisionId = typeof input.approval.decisionId === "string" ? input.approval.decisionId.trim() : "";
  const approverUserId =
    typeof input.approval.approverUserId === "string" ? input.approval.approverUserId.trim() : "";
  if (!decisionId || !approverUserId) return { ok: false as const };
  const [dec] = await deps.db
    .select()
    .from(decisionItems)
    .where(and(eq(decisionItems.id, decisionId), eq(decisionItems.workspaceId, input.workspaceId)))
    .limit(1);
  const ok =
    Boolean(dec) &&
    dec?.subjectKind === "desk_conversation" &&
    dec.subjectId === input.conversationId &&
    dec.payload.tool === DESK_SEND_MESSAGE_TOOL &&
    dec.payload.payloadHash === input.approval.approvedHash &&
    dec.status === "resolved" &&
    dec.resolution?.choice === "approve" &&
    dec.resolvedBy === approverUserId;
  return ok ? { ok: true as const } : { ok: false as const };
}

export function destMismatch(
  input: SendDeskMessageEffectInput,
  bridge: typeof bridges.$inferSelect | undefined,
  conv: typeof convs.$inferSelect,
  lockedSectorId: string | null,
  providerError: string | null,
): string | null {
  if (!bridge) return "bridge_not_found";
  if (conv.bridgeId !== bridge.id) return "bridge_mismatch";
  if (bridge.sectorId !== lockedSectorId) return "bridge_sector_changed";
  if (input.expectedBridgeId !== undefined && conv.bridgeId !== input.expectedBridgeId) {
    return "bridge_mismatch";
  }
  if (bridge.destinationEpoch !== conv.destinationEpoch) return "destination_epoch_mismatch";
  if (
    input.expectedDestinationEpoch !== undefined &&
    conv.destinationEpoch !== input.expectedDestinationEpoch
  ) {
    return "destination_epoch_mismatch";
  }
  if (input.expectedBindingRevision !== undefined && bridge.version !== input.expectedBindingRevision) {
    return "binding_revision_mismatch";
  }
  if (input.expectedExternalKey !== undefined && conv.externalKey !== input.expectedExternalKey) {
    return "external_key_mismatch";
  }
  return providerError;
}

export function denyUnauthorized(
  input: SendDeskMessageEffectInput,
  runRisk: RunRisk,
  effectKey: string,
  body: string,
  attachments: T.DeskAttachment[],
  reason: string,
  meta: DenyMeta,
): Extract<TxResult, { kind: "denied" }> {
  const target = input.requestedTarget?.trim() || "desk:unauthorized";
  const { decision } = evaluateDeskSendGate({
    risk: runRisk,
    destination: { kind: "external", allowed: false, target },
    payload: {
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      bridgeId: input.expectedBridgeId ?? "",
      destinationEpoch: input.expectedDestinationEpoch ?? 0,
      bindingRevision: input.expectedBindingRevision ?? 0,
      externalKey: input.expectedExternalKey ?? "",
      target,
      origin: input.origin,
      effectKey,
      body,
      attachments,
    },
  });
  return {
    kind: "denied",
    reason,
    gateReason: decision.kind === "deny" ? decision.reason : "untrusted_to_external",
    flags: decision.flags,
    ...meta,
  };
}

function pickReturnMessage(value: unknown): string | null {
  if (!isObj(value)) return null;
  for (const key of RETURN_KEYS) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  const reply = value.replyCustomer;
  if (isObj(reply) && typeof reply.text === "string" && reply.text.trim()) return reply.text.trim();
  return null;
}

export function extractProcessReturnMessage(
  output: Record<string, unknown> | null | undefined,
  eventPayload?: Record<string, unknown> | null,
  stepOrder?: readonly string[],
): string | null {
  const top = pickReturnMessage(eventPayload) ?? pickReturnMessage(output);
  if (top) return top;
  if (isObj(output) && isObj(output.steps)) {
    if (stepOrder) {
      for (let i = stepOrder.length - 1; i >= 0; i -= 1) {
        const key = stepOrder[i];
        if (!key || !Object.hasOwn(output.steps, key)) continue;
        const found = pickReturnMessage(output.steps[key]);
        if (found) return found;
      }
      return null;
    }
    const found = new Set<string>();
    for (const key of Object.keys(output.steps)) {
      const msg = pickReturnMessage(output.steps[key]);
      if (msg) found.add(msg);
    }
    return found.size === 1 ? ([...found][0] ?? null) : null;
  }
  return null;
}
