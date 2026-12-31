import type * as T from "@vanr/contract";
import * as C from "../contract-schemas.ts";
import { endpoint as e, NOTHING } from "../endpoint.ts";
import { badPathParam } from "../http.ts";
import * as s from "../schema.ts";

const B = "/api/v1/workspaces/:workspaceId/desk/bridges" as const;
const C0 = "/api/v1/workspaces/:workspaceId/desk/conversations" as const;

type DeskConversationsQuery = {
  platform?: T.DeskPlatform;
  bridgeId?: string;
  status?: T.DeskConversationStatus;
  assignedUserId?: string;
  mine?: boolean;
  unassigned?: boolean;
  sectorId?: string;
  pauseReason?: T.DeskPauseReason;
  q?: string;
  cursor?: string;
  limit?: number;
};

export function deskAttachmentUrl(
  workspaceId: string,
  conversationId: string,
  messageId: string,
  index: number,
): string {
  if (
    badPathParam(workspaceId) !== null ||
    badPathParam(conversationId) !== null ||
    badPathParam(messageId) !== null
  ) {
    throw new RangeError("Desk attachment URL requires valid path identifiers");
  }
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new RangeError("Desk attachment index must be a non-negative safe integer");
  }
  return `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/desk/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/attachments/${index}`;
}

export const desk = {
  listDeskBridges: e("GET", B, s.field("bridges", s.array(C.DeskBridge))),
  createDeskBridge: e("POST", B, C.DeskBridgeCreated).body<T.CreateDeskBridgeInput>(),
  updateDeskBridge: e("PATCH", `${B}/:bridgeId`, C.DeskBridgeUpdated).body<T.UpdateDeskBridgeInput>(),
  deleteDeskBridge: e("DELETE", `${B}/:bridgeId`, NOTHING),
  testDeskBridge: e("POST", `${B}/:bridgeId/test`, C.DeskBridgeTestResult),
  rotateDeskBridgeSecret: e("POST", `${B}/:bridgeId/rotate-secret`, C.DeskBridgeSecretRotated).body<{
    webhookSecret?: string;
    verifyToken?: string;
  }>(),
  pauseDeskBridge: e("POST", `${B}/:bridgeId/pause`, s.field("bridge", C.DeskBridge)),
  resumeDeskBridge: e("POST", `${B}/:bridgeId/resume`, s.field("bridge", C.DeskBridge)),
  getDeskSectorResources: e(
    "GET",
    "/api/v1/workspaces/:workspaceId/desk/sectors/:sectorId/resources",
    C.DeskSectorResources,
  ),
  getDeskHealth: e(
    "GET",
    "/api/v1/workspaces/:workspaceId/desk/health",
    C.DeskHealthSummary,
  ).query<T.DeskHealthWindowQuery>(),
  listDeskConversations: e(
    "GET",
    C0,
    s.field("conversations", s.array(C.DeskConversation)),
  ).query<DeskConversationsQuery>(),
  listDeskConversationsPage: e(
    "GET",
    C0,
    s.object({ conversations: s.array(C.DeskConversation), nextCursor: s.nullable(s.string) }),
  ).query<DeskConversationsQuery>(),
  getDeskConversation: e("GET", `${C0}/:conversationId`, s.field("conversation", C.DeskConversation)),
  updateDeskConversation: e(
    "PATCH",
    `${C0}/:conversationId`,
    s.field("conversation", C.DeskConversation),
  ).body<T.UpdateDeskConversationInput>(),
  listDeskMessages: e(
    "GET",
    `${C0}/:conversationId/messages`,
    C.DeskMessagePage,
  ).query<T.DeskMessagesQuery>(),
  createDeskMessage: e(
    "POST",
    `${C0}/:conversationId/messages`,
    s.field("message", C.DeskMessage),
  ).body<T.CreateDeskMessageInput>(),
  retryDeskMessage: e(
    "POST",
    `${C0}/:conversationId/messages/:messageId/retry`,
    s.field("message", C.DeskMessage),
  ),
  createDeskDraft: e(
    "POST",
    `${C0}/:conversationId/draft`,
    s.field("draft", C.DeskDraftResult),
  ).body<T.CreateDeskDraftInput>(),
};
