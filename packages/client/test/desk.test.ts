import { describe, expect, test } from "bun:test";
import * as C from "../src/contract-schemas.ts";
import { deskAttachmentUrl } from "../src/index.ts";
import * as s from "../src/schema.ts";

describe("deskAttachmentUrl", () => {
  test("builds encoded binary attachment preview URLs for valid identifiers and indices", () => {
    expect(deskAttachmentUrl("ws_1", "conv_1", "msg_1", 0)).toBe(
      "/api/v1/workspaces/ws_1/desk/conversations/conv_1/messages/msg_1/attachments/0",
    );
    expect(deskAttachmentUrl("ws a", "conv café", "msg 100% ok", 4)).toBe(
      "/api/v1/workspaces/ws%20a/desk/conversations/conv%20caf%C3%A9/messages/msg%20100%25%20ok/attachments/4",
    );
  });

  test.each([
    ["empty workspaceId", "", "conv_1", "msg_1", 0],
    ["empty conversationId", "ws_1", "", "msg_1", 0],
    ["empty messageId", "ws_1", "conv_1", "", 0],
    ["dot segment", "ws_1", ".", "msg_1", 0],
    ["parent dot segment", "ws_1", "conv_1", "..", 0],
    ["encoded parent dot segment", "ws_1", "%2e%2e", "msg_1", 0],
    ["forward slash separator", "ws/a", "conv_1", "msg_1", 0],
    ["backslash separator", "ws_1", "conv\\a", "msg_1", 0],
    ["query separator", "ws_1", "conv?x=1", "msg_1", 0],
    ["hash separator", "ws_1", "conv_1", "msg#2", 0],
    ["newline control character", "ws\na", "conv_1", "msg_1", 0],
    ["null control character", "ws_1", "conv_1", "msg\x00a", 0],
    ["non-string runtime identifier", [".."] as unknown as string, "conv_1", "msg_1", 0],
    ["negative index", "ws_1", "conv_1", "msg_1", -1],
    ["fractional index", "ws_1", "conv_1", "msg_1", 1.5],
    ["NaN index", "ws_1", "conv_1", "msg_1", Number.NaN],
    ["Infinity index", "ws_1", "conv_1", "msg_1", Number.POSITIVE_INFINITY],
    ["unsafe integer index", "ws_1", "conv_1", "msg_1", Number.MAX_SAFE_INTEGER + 1],
  ] as const)("rejects %s", (_label, workspaceId, conversationId, messageId, index) => {
    expect(() => deskAttachmentUrl(workspaceId, conversationId, messageId, index)).toThrow(RangeError);
  });
});

describe("desk open audience and multimodal attachment schemas", () => {
  test("parses DeskBridge audienceMode, blocklist, and openPolicy and rejects invalid values", () => {
    const bridge = {
      id: "br_1",
      platform: "whatsapp" as const,
      provider: "uazapi" as const,
      label: "Support",
      mailConnectionId: null,
      baseUrl: null,
      accountRef: null,
      audienceMode: "open" as const,
      allowlist: ["+551100000000"],
      blocklist: ["+551199999999"],
      autoReplyEnabled: true,
      enabled: true,
      deskConfig: {
        openPolicy: {
          maxMessagesPerContactPerMin: 5,
          maxNewContactsPerDay: 200,
          pauseOnHumanReply: true,
        },
      },
      destinationEpoch: 1,
      version: 1,
      webhookUrl: "https://example.com/hook",
      webhookSecretConfigured: true,
      verifyTokenConfigured: false,
      apiTokenConfigured: true,
      createdAt: "2026-12-29T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
    };
    expect(s.parse(C.DeskBridge, bridge)).toEqual(bridge);
    expect(C.DeskBridge.check({ ...bridge, audienceMode: "public" }, "$").ok).toBe(false);
    expect(C.DeskBridge.check({ ...bridge, blocklist: [123] }, "$").ok).toBe(false);
  });

  test("parses DeskAttachment multimodal fields and rejects unknown mediaStatus", () => {
    const attachment = {
      kind: "audio",
      name: "note.ogg",
      mimeType: "audio/ogg",
      mediaStatus: "ready" as const,
      extractedText: "Hello",
      storedMimeType: "audio/ogg",
    };
    expect(s.parse(C.DeskAttachment, attachment)).toEqual(attachment);
    expect(C.DeskAttachment.check({ ...attachment, mediaStatus: "queued" }, "$").ok).toBe(false);
  });

  test("DeskSourceProvenance rejects contradictory published private sources", () => {
    const validPublished = {
      kind: "faq_external_official" as const,
      classification: "published" as const,
      raisesFlagB: false as const,
      resourceId: "pg_1",
    };
    const validPrivate = {
      kind: "workspace_secret" as const,
      classification: "private" as const,
      raisesFlagB: true as const,
    };
    expect(s.parse(C.DeskSourceProvenance, validPublished)).toEqual(validPublished);
    expect(s.parse(C.DeskSourceProvenance, validPrivate)).toEqual(validPrivate);
    expect(
      C.DeskSourceProvenance.check(
        { kind: "workspace_secret", classification: "published", raisesFlagB: false },
        "$",
      ).ok,
    ).toBe(false);
    expect(
      C.DeskSourceProvenance.check(
        { kind: "faq_external_official", classification: "published", raisesFlagB: true },
        "$",
      ).ok,
    ).toBe(false);
  });

  test("parses DeskConfigInput with reapproveViewFilters and rejects invalid flag types", () => {
    const input = {
      debounceMs: 0,
      bases: [{ databaseId: "db_1", viewIds: ["dbv_1"], columns: ["p_name"], reapproveViewFilters: true }],
    };
    expect(s.parse(C.DeskConfigInput, input)).toEqual(input);
    expect(
      C.DeskConfigInput.check(
        { bases: [{ databaseId: "db_1", viewIds: ["v"], columns: ["c"], reapproveViewFilters: "yes" }] },
        "$",
      ).ok,
    ).toBe(false);
    expect(s.parse(C.UpdateDeskBridgeInput, { deskConfig: input })).toEqual({ deskConfig: input });
  });
});
