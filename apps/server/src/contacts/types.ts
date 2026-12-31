import type * as T from "@vanr/contract";
import type { schema } from "@vanr/engine/db";
import { badRequest } from "../http";

export type DeskContactIdentityKind = (typeof schema.DESK_CONTACT_IDENTITY_KINDS)[number];
export type DeskContactMergeStatus = (typeof schema.DESK_CONTACT_MERGE_STATUSES)[number];

export interface DeskContactBaseRowMeta {
  rowId: string;
  tableId: string;
  databaseId: string;
  databaseTitle: string;
}

export interface DeskContactIdentityDto {
  id: string;
  contactId: string;
  platform: T.DeskPlatform;
  identityKind: DeskContactIdentityKind;
  identityValue: string;
  rawValue: string;
  verified: boolean;
  bridgeId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DeskContactSummary {
  id: string;
  displayName: string | null;
  notes: string | null;
  baseRowId: string | null;
  baseRow: DeskContactBaseRowMeta | null;
  mergedIntoContactId: string | null;
  mergedAt: string | null;
  visibleConversationCount: number;
  lastInteractionAt: string | null;
  lastMessagePreview: string | null;
  identities: DeskContactIdentityDto[];
  createdAt: string;
  updatedAt: string;
}

export interface DeskContactDetail extends DeskContactSummary {
  conversations: T.DeskConversation[];
}

export interface DeskContactMergeDto {
  id: string;
  sourceContactId: string;
  targetContactId: string;
  status: DeskContactMergeStatus;
  reason: string;
  matchKey: string | null;
  movedIdentityIds: string[];
  movedConversationIds: string[];
  confirmedByUserId: string | null;
  confirmedAt: string | null;
  revertedByUserId: string | null;
  revertedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DeskContactMergeSuggestion {
  id: string | null;
  sourceContactId: string;
  targetContactId: string;
  reason: string;
  matchKey: string;
  sourceDisplayName: string | null;
  targetDisplayName: string | null;
  status: "suggested";
  persisted: boolean;
}

export function isUnauthenticatedEmailIdentity(value: string): boolean {
  return value.trim().toLowerCase().startsWith("email-unauth:");
}

export function normalizeContactIdentity(
  _platform: T.DeskPlatform,
  kind: DeskContactIdentityKind,
  raw: string,
): { identityValue: string; rawValue: string } {
  const rawValue = raw.trim();
  if (!rawValue || isUnauthenticatedEmailIdentity(rawValue)) {
    throw badRequest("Invalid contact identity value");
  }

  let identityValue: string;
  if (kind === "email") {
    identityValue = rawValue.toLowerCase();
  } else if (kind === "phone") {
    identityValue = rawValue.replace(/\D/g, "");
    if (identityValue.length < 6) {
      throw badRequest("Phone identity must contain at least 6 digits");
    }
  } else if (kind === "handle") {
    identityValue = rawValue.replace(/^@+/, "").toLowerCase();
  } else {
    identityValue = rawValue;
  }

  if (!identityValue || isUnauthenticatedEmailIdentity(identityValue)) {
    throw badRequest("Invalid contact identity value");
  }

  return { identityValue, rawValue };
}

function finalizeInboundIdentity(
  kind: DeskContactIdentityKind,
  identityValue: string,
  rawValue: string,
  verified: boolean,
): { kind: DeskContactIdentityKind; identityValue: string; rawValue: string; verified: boolean } | null {
  const trimmedVal = identityValue.trim();
  const trimmedRaw = rawValue.trim();
  if (
    !trimmedVal ||
    !trimmedRaw ||
    isUnauthenticatedEmailIdentity(trimmedVal) ||
    isUnauthenticatedEmailIdentity(trimmedRaw)
  ) {
    return null;
  }
  return { kind, identityValue: trimmedVal, rawValue: trimmedRaw, verified };
}

export function deriveInboundIdentity(input: {
  platform: T.DeskPlatform;
  externalKey: string;
  contactHandle: string;
  senderAuthenticated?: boolean;
}): { kind: DeskContactIdentityKind; identityValue: string; rawValue: string; verified: boolean } | null {
  if (
    isUnauthenticatedEmailIdentity(input.externalKey) ||
    isUnauthenticatedEmailIdentity(input.contactHandle)
  ) {
    return null;
  }

  if (input.platform === "email") {
    if (input.senderAuthenticated !== true) return null;
    const raw = input.contactHandle.trim();
    if (!raw) return null;
    return finalizeInboundIdentity("email", raw.toLowerCase(), raw, true);
  }

  const verified = input.senderAuthenticated === true;

  if (input.platform === "whatsapp") {
    const extKey = input.externalKey.trim();
    if (extKey.toLowerCase().startsWith("group:")) return null;
    const handleRaw = input.contactHandle.trim();
    const handleDigits = handleRaw.replace(/\D/g, "");
    if (handleDigits.length >= 6) {
      return finalizeInboundIdentity("phone", handleDigits, handleRaw, verified);
    }
    const chatKeyRaw = extKey.toLowerCase().startsWith("chat:") ? extKey.slice(5).trim() : "";
    const chatDigits = chatKeyRaw.replace(/\D/g, "");
    if (chatDigits.length >= 6) {
      return finalizeInboundIdentity("phone", chatDigits, chatKeyRaw, verified);
    }
    const fallback = handleRaw || extKey;
    return finalizeInboundIdentity("external_key", fallback, fallback, verified);
  }

  if (input.platform === "instagram" || input.platform === "facebook") {
    const handleRaw = input.contactHandle.trim();
    const normalizedHandle = handleRaw.replace(/^@+/, "").toLowerCase();
    if (normalizedHandle) {
      return finalizeInboundIdentity("handle", normalizedHandle, handleRaw, verified);
    }
    const fallback = input.externalKey.trim();
    return finalizeInboundIdentity("external_key", fallback, fallback, verified);
  }

  const pluginRaw = input.contactHandle.trim() || input.externalKey.trim();
  return finalizeInboundIdentity("external_key", pluginRaw, pluginRaw, verified);
}
