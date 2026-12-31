import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import type * as T from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, eq, inArray } from "drizzle-orm";
import { seedDeskSector } from "../../test/desk-kit";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { call, ws } from "../../test/route-calls";
import { memberOf, type Person, seedWorkspace } from "../../test/seed";
import type { WorkspaceMember } from "../context";
import { DESK_TEAM_CONSULT_REQUESTED, handleDeskTeamConsultRequested } from "../desk/consult";
import {
  DESK_DECISION_RELAY_APPLIED,
  DESK_DECISION_RELAY_EFFECT_KIND,
  deskDecisionRelayDedupeKey,
  listDeskDecisionRelayOutcomes,
} from "../desk/decision-relay-outcomes";
import { DESK_HANDOFF_REQUESTED, DESK_KNOWLEDGE_GAP, deskOutcomes } from "../desk/outcomes";
import type { BusEvent } from "../events/bus";
import { deskAttachmentBlobKey } from "../integrations/desk-inbound-media-helpers";
import type { RunningServer } from "../server";
import { type DeskLgpdErasureReport, retryPendingLgpdBlobCleanups } from "./erasure";
import { confirmContactMerge } from "./merge";
import { type DeskContactListPage, linkInboundDeskContact, resolveOrLinkInboundContactInTx } from "./service";
import type { DeskContactDetail, DeskContactMergeDto, DeskContactMergeSuggestion } from "./types";

const {
  dbDatabases,
  dbRows,
  dbTables,
  decisionItems,
  deskContactIdentities,
  deskContactMerges,
  deskContacts,
  deskFacts,
  deskIntents,
  deskTurnAttempts,
  deskTurns,
  domainEvents,
  externalBridges,
  externalConversations,
  externalMessages,
  knowledgePages,
  notifications,
  pageRevisions,
  sectorMembers,
} = schema;

const ERASURE_MARKER = "[erased:lgpd]";
const ERASURE_EVENT = "desk.lgpd_erasure_completed";

let server: RunningServer;

beforeAll(async () => {
  server = await startTestServer({
    env: { ALLOW_PRIVATE_NETWORKS: "true", ALLOW_PLAINTEXT_INTEGRATIONS: "true" },
  });
}, SERVER_TEST_MS);

afterAll(async () => {
  await server.stop();
}, SERVER_TEST_MS);

const signMeta = (secret: string, body: string) =>
  `sha256=${createHmac("sha256", secret).update(Buffer.from(body, "utf8")).digest("hex")}`;

const asMember = (workspaceId: string, person: Person, role: T.Role): WorkspaceMember => ({
  workspaceId,
  userId: person.user.id,
  role,
  handle: person.user.email.split("@")[0] ?? person.user.id,
});

const waCloudPayload = (opts: { phone: string; id: string; from: string; name: string; text: string }) =>
  JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        id: "e1",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { phone_number_id: opts.phone },
              contacts: [{ wa_id: opts.from, profile: { name: opts.name } }],
              messages: [{ id: opts.id, from: opts.from, type: "text", text: { body: opts.text } }],
            },
          },
        ],
      },
    ],
  });

async function setupTeam(label: string) {
  const tag = newId(label).slice(-6);
  const admin = await signedIn(server, "Admin", `${label}-admin-${tag}@desk.test`);
  const { workspaceId } = await seedWorkspace(server, admin, `${label}-${tag}`);
  const memberA = await memberOf(server, workspaceId, "MemA", `${label}-a-${tag}@desk.test`);
  const memberB = await memberOf(server, workspaceId, "MemB", `${label}-b-${tag}@desk.test`);
  const outsider = await memberOf(server, workspaceId, "Out", `${label}-out-${tag}@desk.test`);
  const sectorA = await seedDeskSector(server, workspaceId, { name: "Sector A" });
  const sectorB = await seedDeskSector(server, workspaceId, { name: "Sector B" });
  await server.deps.db.insert(sectorMembers).values([
    { workspaceId, sectorId: sectorA, userId: memberA.user.id },
    { workspaceId, sectorId: sectorB, userId: memberB.user.id },
  ]);
  return { tag, admin, memberA, memberB, outsider, workspaceId, w: ws(workspaceId), sectorA, sectorB };
}

async function createBridge(
  admin: Person,
  w: string,
  opts: {
    platform: T.DeskPlatform;
    provider: T.DeskProvider;
    label: string;
    sectorId: string | null;
    accountRef?: string;
    webhookSecret?: string;
    verifyToken?: string;
  },
) {
  const res = await call(admin, "POST", `${w}/desk/bridges`, {
    platform: opts.platform,
    provider: opts.provider,
    label: opts.label,
    baseUrl: `https://${opts.provider}.example`,
    apiToken: newId("tok"),
    ...(opts.accountRef ? { accountRef: opts.accountRef } : {}),
    ...(opts.webhookSecret ? { webhookSecret: opts.webhookSecret } : {}),
    ...(opts.verifyToken ? { verifyToken: opts.verifyToken } : {}),
    sectorId: opts.sectorId,
  });
  expect(res.status).toBe(201);
  return (res.body as { bridge: T.DeskBridge }).bridge;
}

async function seedConv(
  workspaceId: string,
  bridge: Pick<T.DeskBridge, "id" | "platform" | "destinationEpoch">,
  opts: {
    id?: string;
    externalKey?: string;
    contactId?: string | null;
    contactName?: string | null;
    contactHandle?: string;
    lastMessagePreview?: string | null;
    lastMessageAt?: Date | null;
    createdAt?: Date;
  } = {},
) {
  const id = opts.id ?? newId("ecv");
  const at = opts.createdAt ?? new Date("2026-06-01T12:00:00.000Z");
  await server.deps.db.insert(externalConversations).values({
    id,
    workspaceId,
    bridgeId: bridge.id,
    platform: bridge.platform,
    destinationEpoch: bridge.destinationEpoch,
    externalKey: opts.externalKey ?? `key:${id}`,
    contactId: opts.contactId ?? null,
    contactName: opts.contactName ?? null,
    contactHandle: opts.contactHandle ?? `handle-${id}`,
    lastMessagePreview: opts.lastMessagePreview ?? null,
    status: "open",
    lastMessageAt: opts.lastMessageAt === undefined ? at : opts.lastMessageAt,
    createdAt: at,
    updatedAt: at,
  });
  return id;
}

async function seedContact(
  workspaceId: string,
  opts: {
    id?: string;
    displayName?: string | null;
    notes?: string | null;
    baseRowId?: string | null;
    mergedIntoContactId?: string | null;
    mergedAt?: Date | null;
    mergedByUserId?: string | null;
    createdAt?: Date;
  } = {},
) {
  const id = opts.id ?? newId("dct");
  const at = opts.createdAt ?? new Date("2026-06-01T10:00:00.000Z");
  await server.deps.db.insert(deskContacts).values({
    id,
    workspaceId,
    displayName: opts.displayName ?? null,
    notes: opts.notes ?? null,
    baseRowId: opts.baseRowId ?? null,
    mergedIntoContactId: opts.mergedIntoContactId ?? null,
    mergedAt: opts.mergedAt ?? null,
    mergedByUserId: opts.mergedByUserId ?? null,
    createdAt: at,
    updatedAt: at,
  });
  return id;
}

async function seedIdentity(
  workspaceId: string,
  contactId: string,
  opts: {
    platform: T.DeskPlatform;
    identityKind: (typeof schema.DESK_CONTACT_IDENTITY_KINDS)[number];
    identityValue: string;
    rawValue?: string;
    verified?: boolean;
    bridgeId?: string | null;
  },
) {
  const id = newId("dci");
  await server.deps.db.insert(deskContactIdentities).values({
    id,
    workspaceId,
    contactId,
    platform: opts.platform,
    identityKind: opts.identityKind,
    identityValue: opts.identityValue,
    rawValue: opts.rawValue ?? opts.identityValue,
    verified: opts.verified ?? true,
    bridgeId: opts.bridgeId ?? null,
  });
  return id;
}

async function seedBaseRow(workspaceId: string, actorId: string, sectorId: string, title: string) {
  const databaseId = newId("db");
  const tableId = newId("tbl");
  const rowId = newId("row");
  const actor = { type: "person" as const, id: actorId };
  await server.deps.db.insert(dbDatabases).values({
    id: databaseId,
    workspaceId,
    title,
    sectorId,
    createdBy: actor,
  });
  await server.deps.db.insert(dbTables).values({
    id: tableId,
    workspaceId,
    databaseId,
    name: "Records",
    titlePropId: "p_title",
  });
  await server.deps.db.insert(dbRows).values({
    id: rowId,
    workspaceId,
    tableId,
    position: "a0",
    props: { p_title: title },
    createdBy: actor,
    editedBy: actor,
  });
  return { databaseId, tableId, rowId, title };
}

async function seedConversationArtifacts(
  workspaceId: string,
  bridge: T.DeskBridge,
  contactId: string,
  opts: {
    id?: string;
    actorId: string;
    sectorId: string;
    piiText: string;
    email: string;
    phone: string;
    extraMessage?: boolean;
    extraAttempt?: boolean;
    extraFact?: boolean;
  },
) {
  const convId = await seedConv(workspaceId, bridge, {
    id: opts.id,
    contactId,
    contactName: opts.piiText,
    contactHandle: opts.phone,
    lastMessagePreview: opts.piiText,
  });
  const msg1Id = newId("ems");
  const blobToken = newId("btk");
  const att = {
    kind: "image",
    name: "customer-doc.png",
    mediaStatus: "ready" as const,
    storedMimeType: "image/png",
    storedBlobToken: blobToken,
  };
  const blobKey = deskAttachmentBlobKey(workspaceId, msg1Id, 0, att);
  await server.deps.blobs.put(blobKey, new Uint8Array([1, 2, 3, 4]), "image/png");
  const messageRows: (typeof externalMessages.$inferInsert)[] = [
    {
      id: msg1Id,
      workspaceId,
      conversationId: convId,
      bridgeId: bridge.id,
      destinationEpoch: bridge.destinationEpoch,
      direction: "inbound",
      senderType: "contact",
      senderName: opts.piiText,
      body: `Customer message ${opts.piiText} ${opts.email} ${opts.phone}`,
      attachmentsJson: [att],
      deliveryStatus: "received",
    },
  ];
  if (opts.extraMessage) {
    messageRows.push({
      id: newId("ems"),
      workspaceId,
      conversationId: convId,
      bridgeId: bridge.id,
      destinationEpoch: bridge.destinationEpoch,
      direction: "outbound",
      senderType: "person",
      senderId: opts.actorId,
      body: `Reply to ${opts.piiText}`,
      attachmentsJson: [],
      deliveryStatus: "sent",
    });
  }
  await server.deps.db.insert(externalMessages).values(messageRows);

  const now = new Date("2026-06-10T12:00:00.000Z");
  const turnId = newId("trn");
  await server.deps.db.insert(deskTurns).values({
    id: turnId,
    workspaceId,
    sectorId: opts.sectorId,
    bridgeId: bridge.id,
    conversationId: convId,
    destinationEpoch: bridge.destinationEpoch,
    firstInboundSeq: 1,
    lastInboundSeq: 1,
    wantedSeq: 1,
    status: "done",
    availableAt: now,
    maxWaitAt: now,
    autoReplyDeadlineAt: now,
  });

  const attemptRows: (typeof deskTurnAttempts.$inferInsert)[] = [
    { id: newId("dta"), workspaceId, turnId, attemptNo: 1, status: "ok" },
  ];
  if (opts.extraAttempt) {
    attemptRows.push({ id: newId("dta"), workspaceId, turnId, attemptNo: 2, status: "ok" });
  }
  await server.deps.db.insert(deskTurnAttempts).values(attemptRows);

  const factRows: (typeof deskFacts.$inferInsert)[] = [
    {
      id: newId("dft"),
      workspaceId,
      bridgeId: bridge.id,
      conversationId: convId,
      destinationEpoch: bridge.destinationEpoch,
      kind: "lead_field",
      factKey: "email",
      valueText: opts.email,
      sourceMessageId: msg1Id,
      sourceTurnId: turnId,
    },
  ];
  if (opts.extraFact) {
    factRows.push({
      id: newId("dft"),
      workspaceId,
      bridgeId: bridge.id,
      conversationId: convId,
      destinationEpoch: bridge.destinationEpoch,
      kind: "preference",
      factKey: "channel",
      valueText: opts.phone,
      sourceMessageId: msg1Id,
      sourceTurnId: turnId,
    });
  }
  await server.deps.db.insert(deskFacts).values(factRows);

  const intentId = newId("din");
  await server.deps.db.insert(deskIntents).values({
    id: intentId,
    workspaceId,
    sectorId: opts.sectorId,
    bridgeId: bridge.id,
    conversationId: convId,
    turnId,
    destinationEpoch: bridge.destinationEpoch,
    status: "requested",
    summary: `Intake for ${opts.piiText}`,
    fieldsJson: { email: opts.email, phone: opts.phone },
  });

  const decisionId = newId("dec");
  await server.deps.db.insert(decisionItems).values({
    id: decisionId,
    workspaceId,
    sectorId: opts.sectorId,
    kind: "desk_handoff",
    status: "resolved",
    title: `Handoff ${opts.piiText}`,
    summary: `Email ${opts.email} phone ${opts.phone}`,
    subjectKind: "desk_conversation",
    subjectId: convId,
    payload: {
      bridgeId: bridge.id,
      sectorId: opts.sectorId,
      customerEmail: opts.email,
      customerPhone: opts.phone,
      message: opts.piiText,
    },
    resolution: {
      choice: "approve",
      note: `Spoke with ${opts.piiText} at ${opts.email}`,
      deskActions: {
        replyCustomer: { text: `Hi ${opts.piiText}, confirming ${opts.phone}` },
        resumeAi: false,
      },
    },
  });

  const eventId = newId("evt");
  await server.deps.db.insert(domainEvents).values({
    id: eventId,
    workspaceId,
    sectorId: opts.sectorId,
    type: "desk.message_created",
    subjectKind: "desk_conversation",
    subjectId: convId,
    actor: { type: "person", id: opts.actorId },
    untrusted: true,
    payload: {
      email: opts.email,
      phone: opts.phone,
      text: opts.piiText,
    },
  });

  return { convId, msg1Id, blobKey, turnId, intentId, decisionId, eventId };
}

async function seedWikiPage(
  workspaceId: string,
  actorId: string,
  opts: {
    slug: string;
    title: string;
    body: string;
    untrusted?: boolean;
    untrustedReason?: string | null;
    promotionReason?: string;
  },
) {
  const id = newId("pg");
  const author = { type: "person" as const, id: actorId };
  await server.deps.db.insert(knowledgePages).values({
    id,
    workspaceId,
    slug: opts.slug,
    title: opts.title,
    body: opts.body,
    version: 1,
    updatedBy: author,
    untrusted: opts.untrusted ?? false,
    untrustedReason: opts.untrustedReason ?? null,
  });
  await server.deps.db.insert(pageRevisions).values({
    pageId: id,
    version: 1,
    title: opts.title,
    body: opts.body,
    author,
    promotionMeta: opts.promotionReason
      ? {
          brokenLinks: 0,
          contradictions: 0,
          exception: false,
          reason: opts.promotionReason,
          testModel: null,
          uncheckedNeighbors: 0,
        }
      : null,
  });
  return id;
}

describe("desk contacts anti-email-unauth and inbound auto-link", () => {
  test(
    "links WhatsApp webhook and email inbound idempotently, rejects unauthenticated/group/manual unauth, and follows merge chains",
    async () => {
      const t = await setupTeam("autolink");
      const whSecret = `${newId("wh")}_${newId("sec")}`;
      const waBridge = await createBridge(t.admin, t.w, {
        platform: "whatsapp",
        provider: "whatsapp_cloud",
        label: "WA Cloud",
        sectorId: t.sectorA,
        accountRef: `pn-${t.tag}`,
        webhookSecret: whSecret,
        verifyToken: `${newId("vt")}_${t.tag}`,
      });
      const mailBridgeId = newId("ebr");
      const [mailBridge] = await server.deps.db
        .insert(externalBridges)
        .values({
          id: mailBridgeId,
          workspaceId: t.workspaceId,
          platform: "email",
          provider: "email_imap",
          label: "Mail",
          sealedSecrets: "sealed",
          webhookSecretHash: newId("wsh"),
          sectorId: t.sectorA,
        })
        .returning();
      if (!mailBridge) throw new Error("Failed to seed email bridge");

      const hookUrl = `${server.url}/api/v1/webhooks/bridges/${waBridge.id}`;
      const sendHook = async (msgId: string, from: string, name: string, text: string) => {
        const body = waCloudPayload({ phone: `pn-${t.tag}`, id: msgId, from, name, text });
        const res = await fetch(hookUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-hub-signature-256": signMeta(whSecret, body),
          },
          body,
        });
        expect(res.status).toBe(200);
        return (await res.json()) as { conversationId: string };
      };

      const firstHook = await sendHook(`wamid.${t.tag}.1`, "5511988887777", "Maria WA", "First");
      const secondHook = await sendHook(`wamid.${t.tag}.2`, "5511988887777", "Maria WA", "Second");
      expect(secondHook.conversationId).toBe(firstHook.conversationId);

      const [waConv] = await server.deps.db
        .select()
        .from(externalConversations)
        .where(eq(externalConversations.id, firstHook.conversationId));
      expect(waConv?.contactId).toBeTruthy();
      const waIdentities = await server.deps.db
        .select()
        .from(deskContactIdentities)
        .where(eq(deskContactIdentities.workspaceId, t.workspaceId));
      expect(waIdentities).toHaveLength(1);
      expect(waIdentities[0]?.platform).toBe("whatsapp");
      expect(waIdentities[0]?.identityKind).toBe("phone");
      expect(waIdentities[0]?.identityValue).toBe("5511988887777");
      expect(waIdentities[0]?.contactId).toBe(waConv?.contactId ?? "");
      expect(waIdentities[0]?.verified).toBe(true);

      const txConv1 = await seedConv(t.workspaceId, waBridge, {
        externalKey: `chat:+55 (11) 97777-6666`,
        contactHandle: "+55 (11) 97777-6666",
      });
      const txConv2 = await seedConv(t.workspaceId, waBridge, {
        externalKey: `chat:5511977776666`,
        contactHandle: "5511977776666",
      });
      const txRes1 = await server.deps.db.transaction((rawTx) =>
        resolveOrLinkInboundContactInTx(rawTx as unknown as Db, {
          workspaceId: t.workspaceId,
          bridgeId: waBridge.id,
          platform: "whatsapp",
          conversationId: txConv1,
          externalKey: "chat:+55 (11) 97777-6666",
          contactHandle: "+55 (11) 97777-6666",
          contactName: "Formatted Phone",
          senderAuthenticated: true,
          now: new Date(),
        }),
      );
      const txRes2 = await server.deps.db.transaction((rawTx) =>
        resolveOrLinkInboundContactInTx(rawTx as unknown as Db, {
          workspaceId: t.workspaceId,
          bridgeId: waBridge.id,
          platform: "whatsapp",
          conversationId: txConv2,
          externalKey: "chat:5511977776666",
          contactHandle: "5511977776666",
          contactName: "Formatted Phone",
          senderAuthenticated: true,
          now: new Date(),
        }),
      );
      expect(txRes1).not.toBeNull();
      expect(txRes2).toEqual(txRes1);
      const [txConv1Row] = await server.deps.db
        .select()
        .from(externalConversations)
        .where(eq(externalConversations.id, txConv1));
      const [txConv2Row] = await server.deps.db
        .select()
        .from(externalConversations)
        .where(eq(externalConversations.id, txConv2));
      expect(txConv1Row?.contactId).toBe(txRes1?.contactId ?? "");
      expect(txConv2Row?.contactId).toBe(txRes1?.contactId ?? "");

      const mailConv1 = await seedConv(t.workspaceId, mailBridge, {
        externalKey: "email:thread-1",
        contactHandle: "Alice.Client@Example.COM",
      });
      const mailConv2 = await seedConv(t.workspaceId, mailBridge, {
        externalKey: "email:thread-2",
        contactHandle: "alice.client@example.com",
      });
      const mailLink1 = await linkInboundDeskContact(server.deps.db, {
        workspaceId: t.workspaceId,
        bridgeId: mailBridge.id,
        platform: "email",
        conversationId: mailConv1,
        externalKey: "email:thread-1",
        contactHandle: "Alice.Client@Example.COM",
        contactName: "Alice",
        senderAuthenticated: true,
        now: new Date(),
      });
      const mailLink2 = await linkInboundDeskContact(server.deps.db, {
        workspaceId: t.workspaceId,
        bridgeId: mailBridge.id,
        platform: "email",
        conversationId: mailConv2,
        externalKey: "email:thread-2",
        contactHandle: "alice.client@example.com",
        contactName: "Alice",
        senderAuthenticated: true,
        now: new Date(),
      });
      expect(mailLink1).not.toBeNull();
      expect(mailLink2).toEqual(mailLink1);
      const [mailIdRow] = await server.deps.db
        .select()
        .from(deskContactIdentities)
        .where(eq(deskContactIdentities.id, mailLink1?.identityId ?? ""));
      expect(mailIdRow?.identityKind).toBe("email");
      expect(mailIdRow?.identityValue).toBe("alice.client@example.com");
      expect(mailIdRow?.rawValue).toBe("Alice.Client@Example.COM");
      expect(mailIdRow?.verified).toBe(true);

      const contactsBeforeBlocked = (
        await server.deps.db
          .select({ id: deskContacts.id })
          .from(deskContacts)
          .where(eq(deskContacts.workspaceId, t.workspaceId))
      ).length;
      const identitiesBeforeBlocked = (
        await server.deps.db
          .select({ id: deskContactIdentities.id })
          .from(deskContactIdentities)
          .where(eq(deskContactIdentities.workspaceId, t.workspaceId))
      ).length;

      const blockedCases = [
        {
          bridge: mailBridge,
          platform: "email" as const,
          externalKey: "email-unauth:acc1:1:42",
          contactHandle: "spoofed@example.com",
          senderAuthenticated: true,
        },
        {
          bridge: mailBridge,
          platform: "email" as const,
          externalKey: "email:unauth-flag",
          contactHandle: "spoofed2@example.com",
          senderAuthenticated: false,
        },
        {
          bridge: mailBridge,
          platform: "email" as const,
          externalKey: "email:missing-flag",
          contactHandle: "spoofed3@example.com",
          senderAuthenticated: undefined,
        },
        {
          bridge: mailBridge,
          platform: "email" as const,
          externalKey: "email:handle-prefix",
          contactHandle: "EMAIL-UNAUTH:acc1:1:44",
          senderAuthenticated: true,
        },
        {
          bridge: waBridge,
          platform: "whatsapp" as const,
          externalKey: "group:120363000@g.us",
          contactHandle: "120363000@g.us",
          senderAuthenticated: true,
        },
      ];
      for (const c of blockedCases) {
        const cid = await seedConv(t.workspaceId, c.bridge, {
          externalKey: c.externalKey,
          contactHandle: c.contactHandle,
        });
        const input = {
          workspaceId: t.workspaceId,
          bridgeId: c.bridge.id,
          platform: c.platform,
          conversationId: cid,
          externalKey: c.externalKey,
          contactHandle: c.contactHandle,
          senderAuthenticated: c.senderAuthenticated,
          now: new Date(),
        };
        expect(await linkInboundDeskContact(server.deps.db, input)).toBeNull();
        expect(
          await server.deps.db.transaction((rawTx) =>
            resolveOrLinkInboundContactInTx(rawTx as unknown as Db, input),
          ),
        ).toBeNull();
        const [row] = await server.deps.db
          .select({ contactId: externalConversations.contactId })
          .from(externalConversations)
          .where(eq(externalConversations.id, cid));
        expect(row?.contactId).toBeNull();
      }

      expect(
        await server.deps.db
          .select({ id: deskContacts.id })
          .from(deskContacts)
          .where(eq(deskContacts.workspaceId, t.workspaceId)),
      ).toHaveLength(contactsBeforeBlocked);
      expect(
        await server.deps.db
          .select({ id: deskContactIdentities.id })
          .from(deskContactIdentities)
          .where(eq(deskContactIdentities.workspaceId, t.workspaceId)),
      ).toHaveLength(identitiesBeforeBlocked);

      const badManualCases = [
        { platform: "email", identityKind: "email", value: "email-unauth:acc1:1:99" },
        { platform: "email", identityKind: "external_key", value: "  EMAIL-UNAUTH:acc1:1:100 " },
        { platform: "whatsapp", identityKind: "phone", value: "12345" },
      ];
      for (const payload of badManualCases) {
        const res = await call(
          t.admin,
          "POST",
          `${t.w}/desk/contacts/${mailLink1?.contactId}/identities`,
          payload,
        );
        expect(res.status).toBe(400);
        expect((res.body as { error?: { code?: string } }).error?.code).toBe("invalid_request");
      }
      expect(
        await server.deps.db
          .select({ id: deskContactIdentities.id })
          .from(deskContactIdentities)
          .where(eq(deskContactIdentities.workspaceId, t.workspaceId)),
      ).toHaveLength(identitiesBeforeBlocked);

      const midId = await seedContact(t.workspaceId, { displayName: "Merged Mid" });
      const activeTargetId = await seedContact(t.workspaceId, { displayName: "Active Target" });
      const legacySourceId = await seedContact(t.workspaceId, {
        displayName: "Legacy Source",
        mergedIntoContactId: midId,
        mergedAt: new Date(),
      });
      await server.deps.db
        .update(deskContacts)
        .set({ mergedIntoContactId: activeTargetId, mergedAt: new Date() })
        .where(eq(deskContacts.id, midId));
      const chainIdentityId = await seedIdentity(t.workspaceId, legacySourceId, {
        platform: "whatsapp",
        identityKind: "phone",
        identityValue: "5511966665555",
        bridgeId: waBridge.id,
      });
      const convOnMerged = await seedConv(t.workspaceId, waBridge, {
        externalKey: "chat:5511966665555:stale",
        contactId: legacySourceId,
        contactHandle: "5511966665555",
      });
      const convFresh = await seedConv(t.workspaceId, waBridge, {
        externalKey: "chat:5511966665555:fresh",
        contactId: null,
        contactHandle: "5511966665555",
      });
      for (const cid of [convOnMerged, convFresh]) {
        const res = await linkInboundDeskContact(server.deps.db, {
          workspaceId: t.workspaceId,
          bridgeId: waBridge.id,
          platform: "whatsapp",
          conversationId: cid,
          externalKey: `chat:5511966665555`,
          contactHandle: "5511966665555",
          senderAuthenticated: true,
          now: new Date(),
        });
        expect(res).toEqual({ contactId: activeTargetId, identityId: chainIdentityId });
        const [convRow] = await server.deps.db
          .select({ contactId: externalConversations.contactId })
          .from(externalConversations)
          .where(eq(externalConversations.id, cid));
        expect(convRow?.contactId).toBe(activeTargetId);
      }
      const [legacyAfter] = await server.deps.db
        .select({ mergedIntoContactId: deskContacts.mergedIntoContactId })
        .from(deskContacts)
        .where(eq(deskContacts.id, legacySourceId));
      expect(legacyAfter?.mergedIntoContactId).toBe(midId);
    },
    SERVER_TEST_MS,
  );
});

describe("desk contacts visibility ACL and role guards", () => {
  test(
    "filters contacts, conversation counts, previews, and notes by visibleDeskConversationsSql and enforces fail-closed 404/403",
    async () => {
      const t = await setupTeam("acl");
      const bridgeA = await createBridge(t.admin, t.w, {
        platform: "whatsapp",
        provider: "uazapi",
        label: "WA A",
        sectorId: t.sectorA,
      });
      const bridgeB = await createBridge(t.admin, t.w, {
        platform: "whatsapp",
        provider: "uazapi",
        label: "WA B",
        sectorId: t.sectorB,
      });

      const c1 = await seedContact(t.workspaceId, {
        displayName: "Shared Contact",
        notes: "AdminOnlyNoteToken",
      });
      const c2 = await seedContact(t.workspaceId, {
        displayName: "Sector B Only",
        notes: "OtherSecret",
      });
      const tOld = new Date("2026-06-01T10:00:00.000Z");
      const tNew = new Date("2026-06-01T12:00:00.000Z");
      const convA = await seedConv(t.workspaceId, bridgeA, {
        contactId: c1,
        lastMessagePreview: "Secret A",
        lastMessageAt: tOld,
        createdAt: tOld,
      });
      await seedConv(t.workspaceId, bridgeB, {
        contactId: c1,
        lastMessagePreview: "Secret B",
        lastMessageAt: tNew,
        createdAt: tNew,
      });
      await seedConv(t.workspaceId, bridgeB, {
        contactId: c2,
        lastMessagePreview: "Only B",
        lastMessageAt: tNew,
        createdAt: tNew,
      });

      const adminList = await call(t.admin, "GET", `${t.w}/desk/contacts`);
      expect(adminList.status).toBe(200);
      const adminContacts = (adminList.body as DeskContactListPage).contacts;
      expect(adminContacts.map((c) => c.id).sort()).toEqual([c1, c2].sort());
      const adminC1 = adminContacts.find((c) => c.id === c1);
      const adminC2 = adminContacts.find((c) => c.id === c2);
      expect(adminC1?.visibleConversationCount).toBe(2);
      expect(adminC1?.lastMessagePreview).toBe("Secret B");
      expect(adminC1?.notes).toBe("AdminOnlyNoteToken");
      expect(adminC2?.visibleConversationCount).toBe(1);

      const memAList = await call(t.memberA, "GET", `${t.w}/desk/contacts`);
      expect(memAList.status).toBe(200);
      const memAContacts = (memAList.body as DeskContactListPage).contacts;
      expect(memAContacts).toHaveLength(1);
      expect(memAContacts[0]?.id).toBe(c1);
      expect(memAContacts[0]?.visibleConversationCount).toBe(1);
      expect(memAContacts[0]?.lastMessagePreview).toBe("Secret A");
      expect(memAContacts[0]?.lastInteractionAt).toBe(tOld.toISOString());
      expect(memAContacts[0]?.notes).toBeNull();

      const notesSearch = await call(t.memberA, "GET", `${t.w}/desk/contacts?q=AdminOnlyNoteToken`);
      expect(notesSearch.status).toBe(200);
      expect((notesSearch.body as DeskContactListPage).contacts).toEqual([]);

      const outList = await call(t.outsider, "GET", `${t.w}/desk/contacts`);
      expect(outList.status).toBe(200);
      expect((outList.body as DeskContactListPage).contacts).toEqual([]);

      const memAC1 = await call(t.memberA, "GET", `${t.w}/desk/contacts/${c1}`);
      expect(memAC1.status).toBe(200);
      const detail = (memAC1.body as { contact: DeskContactDetail }).contact;
      expect(detail.visibleConversationCount).toBe(1);
      expect(detail.lastMessagePreview).toBe("Secret A");
      expect(detail.notes).toBeNull();
      expect(detail.conversations.map((c) => c.id)).toEqual([convA]);

      expect((await call(t.memberA, "GET", `${t.w}/desk/contacts/${c2}`)).status).toBe(404);
      expect((await call(t.outsider, "GET", `${t.w}/desk/contacts/${c2}`)).status).toBe(404);
      expect(
        (await call(t.memberA, "PATCH", `${t.w}/desk/contacts/${c2}`, { displayName: "Nope" })).status,
      ).toBe(404);
      expect(
        (
          await call(t.memberA, "POST", `${t.w}/desk/contacts/${c2}/identities`, {
            platform: "whatsapp",
            identityKind: "phone",
            value: "5511955554444",
          })
        ).status,
      ).toBe(404);

      expect((await call(t.memberA, "PATCH", `${t.w}/desk/contacts/${c1}`, { notes: "hack" })).status).toBe(
        403,
      );
      const [c1After] = await server.deps.db
        .select({ notes: deskContacts.notes })
        .from(deskContacts)
        .where(eq(deskContacts.id, c1));
      expect(c1After?.notes).toBe("AdminOnlyNoteToken");

      expect(
        (await call(t.memberA, "POST", `${t.w}/desk/contacts`, { displayName: "Forbidden" })).status,
      ).toBe(403);
    },
    SERVER_TEST_MS,
  );
});

describe("desk contacts optional N:1 Base row link under unified guard", () => {
  test(
    "supports N:1 links to readable rows and masks, denies unlink, and hides filter leaks for unreadable rows",
    async () => {
      const t = await setupTeam("base");
      const bridgeA = await createBridge(t.admin, t.w, {
        platform: "whatsapp",
        provider: "uazapi",
        label: "WA A",
        sectorId: t.sectorA,
      });
      const baseA = await seedBaseRow(t.workspaceId, t.admin.user.id, t.sectorA, "Sector A CRM");
      const baseB = await seedBaseRow(t.workspaceId, t.admin.user.id, t.sectorB, "Sector B CRM");

      const createdRes = await call(t.admin, "POST", `${t.w}/desk/contacts`, {
        displayName: "Linked One",
        baseRowId: baseA.rowId,
      });
      expect(createdRes.status).toBe(201);
      const c1 = (createdRes.body as { contact: DeskContactDetail }).contact;
      expect(c1.baseRowId).toBe(baseA.rowId);
      expect(c1.baseRow).toEqual({
        rowId: baseA.rowId,
        tableId: baseA.tableId,
        databaseId: baseA.databaseId,
        databaseTitle: baseA.title,
      });
      await seedConv(t.workspaceId, bridgeA, { contactId: c1.id, lastMessagePreview: "Hi A" });

      const c2Id = await seedContact(t.workspaceId, { displayName: "Linked Two" });
      await seedConv(t.workspaceId, bridgeA, { contactId: c2Id, lastMessagePreview: "Hi A2" });
      const patchA = await call(t.admin, "PATCH", `${t.w}/desk/contacts/${c2Id}`, {
        baseRowId: baseA.rowId,
      });
      expect(patchA.status).toBe(200);
      const c2 = (patchA.body as { contact: DeskContactDetail }).contact;
      expect(c2.baseRowId).toBe(baseA.rowId);
      expect(c2.baseRow?.databaseId).toBe(baseA.databaseId);

      const memFilterA = await call(t.memberA, "GET", `${t.w}/desk/contacts?baseRowId=${baseA.rowId}`);
      expect(memFilterA.status).toBe(200);
      expect((memFilterA.body as DeskContactListPage).contacts.map((c) => c.id).sort()).toEqual(
        [c1.id, c2Id].sort(),
      );
      expect(
        (memFilterA.body as DeskContactListPage).contacts.every(
          (c) => c.baseRowId === baseA.rowId && c.baseRow?.databaseId === baseA.databaseId,
        ),
      ).toBe(true);

      expect(
        (await call(t.memberA, "PATCH", `${t.w}/desk/contacts/${c1.id}`, { baseRowId: baseB.rowId })).status,
      ).toBe(404);
      expect(
        (await call(t.memberA, "PATCH", `${t.w}/desk/contacts/${c1.id}`, { baseRowId: "nonexistent_row" }))
          .status,
      ).toBe(404);

      const linkB = await call(t.admin, "PATCH", `${t.w}/desk/contacts/${c1.id}`, {
        baseRowId: baseB.rowId,
      });
      expect(linkB.status).toBe(200);
      expect((linkB.body as { contact: DeskContactDetail }).contact.baseRowId).toBe(baseB.rowId);
      expect((linkB.body as { contact: DeskContactDetail }).contact.baseRow?.databaseId).toBe(
        baseB.databaseId,
      );

      const memList = await call(t.memberA, "GET", `${t.w}/desk/contacts`);
      expect(memList.status).toBe(200);
      const memC1List = (memList.body as DeskContactListPage).contacts.find((c) => c.id === c1.id);
      expect(memC1List?.baseRowId).toBeNull();
      expect(memC1List?.baseRow).toBeNull();

      const memGet = await call(t.memberA, "GET", `${t.w}/desk/contacts/${c1.id}`);
      expect(memGet.status).toBe(200);
      const memC1 = (memGet.body as { contact: DeskContactDetail }).contact;
      expect(memC1.baseRowId).toBeNull();
      expect(memC1.baseRow).toBeNull();

      const adminGet = await call(t.admin, "GET", `${t.w}/desk/contacts/${c1.id}`);
      expect(adminGet.status).toBe(200);
      expect((adminGet.body as { contact: DeskContactDetail }).contact.baseRowId).toBe(baseB.rowId);
      expect((adminGet.body as { contact: DeskContactDetail }).contact.baseRow?.databaseId).toBe(
        baseB.databaseId,
      );

      const unlinkDenied = await call(t.memberA, "PATCH", `${t.w}/desk/contacts/${c1.id}`, {
        baseRowId: null,
      });
      expect(unlinkDenied.status).toBe(404);
      const replaceDenied = await call(t.memberA, "PATCH", `${t.w}/desk/contacts/${c1.id}`, {
        baseRowId: baseA.rowId,
      });
      expect(replaceDenied.status).toBe(404);
      const probeDenied = await call(t.memberA, "PATCH", `${t.w}/desk/contacts/${c1.id}`, {
        baseRowId: baseB.rowId,
      });
      expect(probeDenied.status).toBe(404);
      const [afterUnlinkTry] = await server.deps.db
        .select({ baseRowId: deskContacts.baseRowId })
        .from(deskContacts)
        .where(eq(deskContacts.id, c1.id));
      expect(afterUnlinkTry?.baseRowId).toBe(baseB.rowId);

      const memFilterB = await call(t.memberA, "GET", `${t.w}/desk/contacts?baseRowId=${baseB.rowId}`);
      expect(memFilterB.status).toBe(200);
      expect((memFilterB.body as DeskContactListPage).contacts).toEqual([]);

      const adminFilterB = await call(t.admin, "GET", `${t.w}/desk/contacts?baseRowId=${baseB.rowId}`);
      expect(adminFilterB.status).toBe(200);
      expect((adminFilterB.body as DeskContactListPage).contacts.map((c) => c.id)).toEqual([c1.id]);
    },
    SERVER_TEST_MS,
  );
});

describe("desk contacts suggested reversible merge", () => {
  test(
    "suggests without auto-merging, confirms and reverts cleanly, persists manual suggestions, and serializes concurrent conflicts",
    async () => {
      const t = await setupTeam("merge");
      const bridgeA = await createBridge(t.admin, t.w, {
        platform: "whatsapp",
        provider: "uazapi",
        label: "WA A",
        sectorId: t.sectorA,
      });
      const cTgt = await seedContact(t.workspaceId, {
        displayName: "Ana Target",
        createdAt: new Date("2026-06-01T10:00:00.000Z"),
      });
      const cSrc = await seedContact(t.workspaceId, {
        displayName: "Ana Source",
        createdAt: new Date("2026-06-01T11:00:00.000Z"),
      });
      const tgtEmailId = await seedIdentity(t.workspaceId, cTgt, {
        platform: "email",
        identityKind: "email",
        identityValue: "shared@example.com",
      });
      const srcPluginEmailId = await seedIdentity(t.workspaceId, cSrc, {
        platform: "plugin",
        identityKind: "email",
        identityValue: "shared@example.com",
        rawValue: "SHARED@example.com",
      });
      const srcPhoneId = await seedIdentity(t.workspaceId, cSrc, {
        platform: "whatsapp",
        identityKind: "phone",
        identityValue: "5511944443333",
        bridgeId: bridgeA.id,
      });
      const convTgt = await seedConv(t.workspaceId, bridgeA, { contactId: cTgt });
      const convSrc = await seedConv(t.workspaceId, bridgeA, { contactId: cSrc });

      const cPhoneTgt = await seedContact(t.workspaceId, {
        displayName: "Phone Target",
        createdAt: new Date("2026-06-01T08:00:00.000Z"),
      });
      const cPhoneSrc = await seedContact(t.workspaceId, {
        displayName: "Phone Source",
        createdAt: new Date("2026-06-01T09:00:00.000Z"),
      });
      await seedIdentity(t.workspaceId, cPhoneTgt, {
        platform: "whatsapp",
        identityKind: "phone",
        identityValue: "5511933332222",
      });
      await seedIdentity(t.workspaceId, cPhoneSrc, {
        platform: "plugin",
        identityKind: "phone",
        identityValue: "5511933332222",
      });

      const sugRes = await call(t.admin, "GET", `${t.w}/desk/contacts/merge-suggestions`);
      expect(sugRes.status).toBe(200);
      const suggestions = (sugRes.body as { suggestions: DeskContactMergeSuggestion[] }).suggestions;
      expect(suggestions).toContainEqual(
        expect.objectContaining({
          id: null,
          sourceContactId: cSrc,
          targetContactId: cTgt,
          matchKey: "identity:email:shared@example.com",
          status: "suggested",
          persisted: false,
        }),
      );
      expect(suggestions).toContainEqual(
        expect.objectContaining({
          id: null,
          sourceContactId: cPhoneSrc,
          targetContactId: cPhoneTgt,
          matchKey: "identity:phone:5511933332222",
          status: "suggested",
          persisted: false,
        }),
      );

      const activeBeforeMerge = await server.deps.db
        .select({ id: deskContacts.id, mergedInto: deskContacts.mergedIntoContactId })
        .from(deskContacts)
        .where(inArray(deskContacts.id, [cSrc, cTgt]));
      expect(activeBeforeMerge.every((r) => r.mergedInto === null)).toBe(true);

      expect(
        (
          await call(t.memberA, "POST", `${t.w}/desk/contacts/merges`, {
            sourceContactId: cSrc,
            targetContactId: cTgt,
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await call(t.admin, "POST", `${t.w}/desk/contacts/merges`, {
            sourceContactId: cTgt,
            targetContactId: cTgt,
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await call(t.admin, "POST", `${t.w}/desk/contacts/merges`, {
            mode: "suggest",
            sourceContactId: cSrc,
            targetContactId: cTgt,
          })
        ).status,
      ).toBe(400);

      const confirmRes = await call(t.admin, "POST", `${t.w}/desk/contacts/merges`, {
        sourceContactId: cSrc,
        targetContactId: cTgt,
        reason: "Confirmed duplicate email",
      });
      expect(confirmRes.status).toBe(200);
      const merged = (confirmRes.body as { merge: DeskContactMergeDto }).merge;
      expect(merged.status).toBe("merged");
      expect(merged.movedIdentityIds).toEqual([srcPluginEmailId, srcPhoneId].sort());
      expect(merged.movedConversationIds).toEqual([convSrc]);
      expect(merged.confirmedByUserId).toBe(t.admin.user.id);
      expect(merged.confirmedAt).toBeTruthy();

      const movedIdsAfter = await server.deps.db
        .select({ id: deskContactIdentities.id, contactId: deskContactIdentities.contactId })
        .from(deskContactIdentities)
        .where(inArray(deskContactIdentities.id, [tgtEmailId, srcPluginEmailId, srcPhoneId]));
      expect(movedIdsAfter.every((r) => r.contactId === cTgt)).toBe(true);
      const convsAfter = await server.deps.db
        .select({ id: externalConversations.id, contactId: externalConversations.contactId })
        .from(externalConversations)
        .where(inArray(externalConversations.id, [convTgt, convSrc]));
      expect(convsAfter.every((r) => r.contactId === cTgt)).toBe(true);
      const [srcAfterMerge] = await server.deps.db
        .select({ mergedIntoContactId: deskContacts.mergedIntoContactId })
        .from(deskContacts)
        .where(eq(deskContacts.id, cSrc));
      expect(srcAfterMerge?.mergedIntoContactId).toBe(cTgt);

      const doubleMerge = await call(t.admin, "POST", `${t.w}/desk/contacts/merges`, {
        sourceContactId: cSrc,
        targetContactId: cPhoneTgt,
      });
      expect(doubleMerge.status).toBe(409);
      expect((doubleMerge.body as { error?: { code?: string } }).error?.code).toBe(
        "contact.merge_invalid_state",
      );

      const revertRes = await call(t.admin, "POST", `${t.w}/desk/contacts/merges/${merged.id}/revert`);
      expect(revertRes.status).toBe(200);
      const reverted = (revertRes.body as { merge: DeskContactMergeDto }).merge;
      expect(reverted.status).toBe("reverted");
      expect(reverted.revertedByUserId).toBe(t.admin.user.id);
      expect(reverted.revertedAt).toBeTruthy();

      const restoredIds = await server.deps.db
        .select({ id: deskContactIdentities.id, contactId: deskContactIdentities.contactId })
        .from(deskContactIdentities)
        .where(inArray(deskContactIdentities.id, [tgtEmailId, srcPluginEmailId, srcPhoneId]));
      expect(restoredIds.find((r) => r.id === tgtEmailId)?.contactId).toBe(cTgt);
      expect(restoredIds.find((r) => r.id === srcPluginEmailId)?.contactId).toBe(cSrc);
      expect(restoredIds.find((r) => r.id === srcPhoneId)?.contactId).toBe(cSrc);
      const restoredConvs = await server.deps.db
        .select({ id: externalConversations.id, contactId: externalConversations.contactId })
        .from(externalConversations)
        .where(inArray(externalConversations.id, [convTgt, convSrc]));
      expect(restoredConvs.find((r) => r.id === convTgt)?.contactId).toBe(cTgt);
      expect(restoredConvs.find((r) => r.id === convSrc)?.contactId).toBe(cSrc);
      const [srcAfterRevert] = await server.deps.db
        .select({
          mergedIntoContactId: deskContacts.mergedIntoContactId,
          mergedAt: deskContacts.mergedAt,
        })
        .from(deskContacts)
        .where(eq(deskContacts.id, cSrc));
      expect(srcAfterRevert?.mergedIntoContactId).toBeNull();
      expect(srcAfterRevert?.mergedAt).toBeNull();

      const doubleRevert = await call(t.admin, "POST", `${t.w}/desk/contacts/merges/${merged.id}/revert`);
      expect(doubleRevert.status).toBe(409);
      expect((doubleRevert.body as { error?: { code?: string } }).error?.code).toBe(
        "contact.merge_not_revertible",
      );

      const cRaceA = await seedContact(t.workspaceId, { displayName: "Race A" });
      const cRaceB = await seedContact(t.workspaceId, { displayName: "Race B" });
      await seedIdentity(t.workspaceId, cRaceA, {
        platform: "whatsapp",
        identityKind: "phone",
        identityValue: "5511922221111",
      });
      await seedIdentity(t.workspaceId, cRaceB, {
        platform: "email",
        identityKind: "email",
        identityValue: "race@example.com",
      });
      const adminMe = asMember(t.workspaceId, t.admin, "owner");
      const raceResults = await Promise.allSettled([
        confirmContactMerge(server.deps, adminMe, { sourceContactId: cRaceA, targetContactId: cRaceB }),
        confirmContactMerge(server.deps, adminMe, { sourceContactId: cRaceB, targetContactId: cRaceA }),
      ]);
      const fulfilled = raceResults.filter(
        (r): r is PromiseFulfilledResult<DeskContactMergeDto> => r.status === "fulfilled",
      );
      const rejected = raceResults.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(fulfilled[0]?.value.status).toBe("merged");
      expect(rejected[0]?.reason).toMatchObject({ status: 409, code: "contact.merge_invalid_state" });

      const winner = fulfilled[0]?.value as DeskContactMergeDto;
      const raceRows = await server.deps.db
        .select({ id: deskContacts.id, mergedInto: deskContacts.mergedIntoContactId })
        .from(deskContacts)
        .where(inArray(deskContacts.id, [cRaceA, cRaceB]));
      expect(raceRows.find((r) => r.id === winner.sourceContactId)?.mergedInto).toBe(winner.targetContactId);
      expect(raceRows.find((r) => r.id === winner.targetContactId)?.mergedInto).toBeNull();
      const raceIdentities = await server.deps.db
        .select({ contactId: deskContactIdentities.contactId })
        .from(deskContactIdentities)
        .where(inArray(deskContactIdentities.id, winner.movedIdentityIds));
      expect(raceIdentities.every((r) => r.contactId === winner.targetContactId)).toBe(true);

      const suggestRes = await call(t.admin, "POST", `${t.w}/desk/contacts/merges`, {
        mode: "suggest",
        sourceContactId: cPhoneSrc,
        targetContactId: cPhoneTgt,
        reason: "Manual operator suggestion",
        matchKey: "manual:case-9",
      });
      expect(suggestRes.status).toBe(201);
      const persistedSug = (suggestRes.body as { merge: DeskContactMergeDto }).merge;
      expect(persistedSug.status).toBe("suggested");
      expect(persistedSug.movedIdentityIds).toEqual([]);

      const listSug2 = await call(t.admin, "GET", `${t.w}/desk/contacts/merge-suggestions`);
      expect(listSug2.status).toBe(200);
      expect((listSug2.body as { suggestions: DeskContactMergeSuggestion[] }).suggestions).toContainEqual(
        expect.objectContaining({
          id: persistedSug.id,
          sourceContactId: cPhoneSrc,
          targetContactId: cPhoneTgt,
          matchKey: "manual:case-9",
          status: "suggested",
          persisted: true,
        }),
      );

      const confirmSug = await call(t.admin, "POST", `${t.w}/desk/contacts/merges`, {
        sourceContactId: cPhoneSrc,
        targetContactId: cPhoneTgt,
        mergeId: persistedSug.id,
      });
      expect(confirmSug.status).toBe(200);
      const confirmedSug = (confirmSug.body as { merge: DeskContactMergeDto }).merge;
      expect(confirmedSug.id).toBe(persistedSug.id);
      expect(confirmedSug.status).toBe("merged");
      const [phoneSrcAfter] = await server.deps.db
        .select({ mergedIntoContactId: deskContacts.mergedIntoContactId })
        .from(deskContacts)
        .where(eq(deskContacts.id, cPhoneSrc));
      expect(phoneSrcAfter?.mergedIntoContactId).toBe(cPhoneTgt);
    },
    SERVER_TEST_MS,
  );
});

describe("desk LGPD erasure", () => {
  test(
    "enforces role/404 guards, erases full contact graph + blobs + PII + merged sources, flags derived wiki pages, and preserves control data",
    async () => {
      const t = await setupTeam("lgpd");
      const bridgeA = await createBridge(t.admin, t.w, {
        platform: "whatsapp",
        provider: "uazapi",
        label: "WA A",
        sectorId: t.sectorA,
      });
      const baseA = await seedBaseRow(t.workspaceId, t.admin.user.id, t.sectorA, "Customers");

      expect((await call(t.memberA, "DELETE", `${t.w}/desk/conversations/ecv_missing`)).status).toBe(403);
      expect((await call(t.memberA, "DELETE", `${t.w}/desk/contacts/dct_missing`)).status).toBe(403);
      expect((await call(t.admin, "DELETE", `${t.w}/desk/conversations/ecv_missing`)).status).toBe(404);
      expect((await call(t.admin, "DELETE", `${t.w}/desk/contacts/dct_missing`)).status).toBe(404);

      const victimEmail = "pii-victim@example.com";
      const victimPhone = "+5511912345678";
      const victimName = "Victim Secret Person";
      const mergedName = "Old Merged PII Alias";
      const targetId = await seedContact(t.workspaceId, {
        displayName: victimName,
        notes: `Sensitive note for ${victimEmail}`,
        baseRowId: baseA.rowId,
      });
      const mergedSrcId = await seedContact(t.workspaceId, {
        displayName: mergedName,
        notes: `Merged secret ${victimPhone}`,
        mergedIntoContactId: targetId,
        mergedAt: new Date("2026-06-05T10:00:00.000Z"),
        mergedByUserId: t.admin.user.id,
      });
      await seedIdentity(t.workspaceId, targetId, {
        platform: "email",
        identityKind: "email",
        identityValue: victimEmail,
      });
      await seedIdentity(t.workspaceId, targetId, {
        platform: "whatsapp",
        identityKind: "phone",
        identityValue: "5511912345678",
        rawValue: victimPhone,
        bridgeId: bridgeA.id,
      });
      const suggestedOtherId = await seedContact(t.workspaceId, { displayName: "Other Active" });
      const mergedRowId = newId("dcm");
      const suggestedRowId = newId("dcm");
      await server.deps.db.insert(deskContactMerges).values([
        {
          id: mergedRowId,
          workspaceId: t.workspaceId,
          sourceContactId: mergedSrcId,
          targetContactId: targetId,
          status: "merged",
          reason: `Matched ${victimEmail}`,
          matchKey: `identity:email:${victimEmail}`,
          confirmedByUserId: t.admin.user.id,
          confirmedAt: new Date("2026-06-05T10:00:00.000Z"),
        },
        {
          id: suggestedRowId,
          workspaceId: t.workspaceId,
          sourceContactId: suggestedOtherId,
          targetContactId: targetId,
          status: "suggested",
          reason: `Maybe ${victimPhone}`,
          matchKey: `identity:phone:5511912345678`,
        },
      ]);

      const victim = await seedConversationArtifacts(t.workspaceId, bridgeA, targetId, {
        actorId: t.admin.user.id,
        sectorId: t.sectorA,
        piiText: victimName,
        email: victimEmail,
        phone: victimPhone,
        extraMessage: true,
        extraAttempt: true,
        extraFact: true,
      });
      const contactDecisionId = newId("dec");
      await server.deps.db.insert(decisionItems).values({
        id: contactDecisionId,
        workspaceId: t.workspaceId,
        sectorId: t.sectorA,
        kind: "desk_handoff",
        status: "pending",
        title: `Contact review ${mergedName}`,
        summary: `Linked ${victimPhone}`,
        subjectKind: "desk_contact",
        subjectId: targetId,
        payload: { contactId: targetId, phone: victimPhone, email: victimEmail },
      });
      const contactEventId = newId("evt");
      const identityEventId = newId("evt");
      await server.deps.db.insert(domainEvents).values([
        {
          id: contactEventId,
          workspaceId: t.workspaceId,
          sectorId: t.sectorA,
          type: "desk.contact_updated",
          subjectKind: "desk_contact",
          subjectId: targetId,
          actor: { type: "person", id: t.admin.user.id },
          payload: { name: victimName, email: victimEmail },
        },
        {
          id: identityEventId,
          workspaceId: t.workspaceId,
          sectorId: t.sectorA,
          type: "desk.handoff_requested",
          subjectKind: "other",
          subjectId: "other_sub",
          actor: { type: "person", id: t.admin.user.id },
          payload: { contactEmail: victimEmail },
        },
      ]);

      const wikiFromConv = await seedWikiPage(t.workspaceId, t.admin.user.id, {
        slug: `faq-${t.tag}`,
        title: "Derived FAQ",
        body: "Generalized FAQ content kept intact",
        untrusted: true,
        untrustedReason: `desk:${victim.convId}`,
      });
      const wikiFromIntent = await seedWikiPage(t.workspaceId, t.admin.user.id, {
        slug: `policy-${t.tag}`,
        title: "Promoted Policy",
        body: "Official policy body kept intact",
        promotionReason: `Promoted from ${victim.intentId}`,
      });
      const wikiControl = await seedWikiPage(t.workspaceId, t.admin.user.id, {
        slug: `handbook-${t.tag}`,
        title: "Clean Handbook",
        body: "Unrelated handbook body",
      });

      const controlContactId = await seedContact(t.workspaceId, {
        displayName: "Control Customer",
        notes: "Control note must stay",
      });
      await seedIdentity(t.workspaceId, controlContactId, {
        platform: "email",
        identityKind: "email",
        identityValue: "control@example.com",
      });
      const control = await seedConversationArtifacts(t.workspaceId, bridgeA, controlContactId, {
        id: "ec_control",
        actorId: t.admin.user.id,
        sectorId: t.sectorA,
        piiText: "Control Customer",
        email: "control@example.com",
        phone: "+5511900000000",
      });

      const expectedFlagged = [wikiFromConv, wikiFromIntent].sort();
      const eraseRes = await call(t.admin, "DELETE", `${t.w}/desk/contacts/${targetId}`);
      expect(eraseRes.status).toBe(200);
      const report = eraseRes.body as DeskLgpdErasureReport;
      expect(report).toMatchObject({
        scope: "contact",
        targetId,
        conversationsDeleted: 1,
        messagesDeleted: 2,
        attachmentsRemoved: 1,
        factsDeleted: 2,
        turnsDeleted: 1,
        turnAttemptsDeleted: 2,
        intentsDeleted: 1,
        identitiesDeleted: 2,
        decisionsRedacted: 2,
        eventsRedacted: 3,
        flaggedWikiPageIds: expectedFlagged,
      });
      expect(typeof report.auditEventId).toBe("string");
      expect(report.auditEventId.length).toBeGreaterThan(0);

      expect(await server.deps.blobs.get(victim.blobKey)).toBeNull();
      expect(
        await server.deps.db
          .select()
          .from(externalMessages)
          .where(eq(externalMessages.conversationId, victim.convId)),
      ).toHaveLength(0);
      expect(
        await server.deps.db.select().from(deskFacts).where(eq(deskFacts.conversationId, victim.convId)),
      ).toHaveLength(0);
      expect(
        await server.deps.db.select().from(deskTurns).where(eq(deskTurns.conversationId, victim.convId)),
      ).toHaveLength(0);
      expect(
        await server.deps.db
          .select()
          .from(deskTurnAttempts)
          .where(eq(deskTurnAttempts.turnId, victim.turnId)),
      ).toHaveLength(0);
      expect(
        await server.deps.db.select().from(deskIntents).where(eq(deskIntents.conversationId, victim.convId)),
      ).toHaveLength(0);
      expect(
        await server.deps.db
          .select()
          .from(externalConversations)
          .where(eq(externalConversations.id, victim.convId)),
      ).toHaveLength(0);
      expect(
        await server.deps.db
          .select()
          .from(deskContactIdentities)
          .where(inArray(deskContactIdentities.contactId, [targetId, mergedSrcId])),
      ).toHaveLength(0);

      const erasedContacts = await server.deps.db
        .select()
        .from(deskContacts)
        .where(inArray(deskContacts.id, [targetId, mergedSrcId]));
      expect(erasedContacts).toHaveLength(2);
      for (const c of erasedContacts) {
        expect(c.displayName).toBeNull();
        expect(c.notes).toBeNull();
        expect(c.baseRowId).toBeNull();
        expect(c.erasedAt).not.toBeNull();
      }

      const mergeRows = await server.deps.db
        .select()
        .from(deskContactMerges)
        .where(inArray(deskContactMerges.id, [mergedRowId, suggestedRowId]));
      expect(mergeRows.find((r) => r.id === mergedRowId)?.reason).toBe(ERASURE_MARKER);
      expect(mergeRows.find((r) => r.id === mergedRowId)?.matchKey).toBeNull();
      expect(mergeRows.find((r) => r.id === suggestedRowId)?.status).toBe("dismissed");
      expect(mergeRows.find((r) => r.id === suggestedRowId)?.reason).toBe(ERASURE_MARKER);
      expect(mergeRows.find((r) => r.id === suggestedRowId)?.matchKey).toBeNull();

      const piiTokens = [victimEmail, victimPhone, victimName, mergedName, "Customer message"];
      const redactedDecisions = await server.deps.db
        .select()
        .from(decisionItems)
        .where(inArray(decisionItems.id, [victim.decisionId, contactDecisionId]))
        .orderBy(asc(decisionItems.id));
      expect(redactedDecisions).toHaveLength(2);
      for (const row of redactedDecisions) {
        expect(row.title).toBe(ERASURE_MARKER);
        expect(row.summary).toBe(ERASURE_MARKER);
        expect(row.payload.marker).toBe(ERASURE_MARKER);
        expect(row.payload.redacted).toBe(true);
        const serialized = JSON.stringify(row);
        for (const token of piiTokens) expect(serialized).not.toContain(token);
      }
      const resolvedDecision = redactedDecisions.find((r) => r.id === victim.decisionId);
      expect(resolvedDecision?.resolution?.choice).toBe("approve");
      expect(resolvedDecision?.resolution?.note).toBe(ERASURE_MARKER);
      expect(resolvedDecision?.resolution?.deskActions?.replyCustomer?.text).toBe(ERASURE_MARKER);

      const redactedEvents = await server.deps.db
        .select()
        .from(domainEvents)
        .where(inArray(domainEvents.id, [victim.eventId, contactEventId, identityEventId]));
      expect(redactedEvents).toHaveLength(3);
      for (const ev of redactedEvents) {
        expect(ev.payload.marker).toBe(ERASURE_MARKER);
        expect(ev.payload.redacted).toBe(true);
        const serialized = JSON.stringify(ev);
        for (const token of piiTokens) expect(serialized).not.toContain(token);
      }

      const [auditEvent] = await server.deps.db
        .select()
        .from(domainEvents)
        .where(eq(domainEvents.id, report.auditEventId));
      expect(auditEvent?.type).toBe(ERASURE_EVENT);
      expect(auditEvent?.subjectKind).toBe("desk_contact");
      expect(auditEvent?.subjectId).toBe(targetId);
      expect(auditEvent?.payload.flaggedWikiPageIds).toEqual(expectedFlagged);

      const wikiAfter = await server.deps.db
        .select()
        .from(knowledgePages)
        .where(inArray(knowledgePages.id, [wikiFromConv, wikiFromIntent, wikiControl]));
      expect(wikiAfter).toHaveLength(3);
      expect(wikiAfter.every((p) => p.deletedAt === null)).toBe(true);
      expect(wikiAfter.find((p) => p.id === wikiFromConv)?.body).toBe("Generalized FAQ content kept intact");
      expect(wikiAfter.find((p) => p.id === wikiFromIntent)?.body).toBe("Official policy body kept intact");

      expect(await server.deps.blobs.get(control.blobKey)).not.toBeNull();
      const [controlContactAfter] = await server.deps.db
        .select()
        .from(deskContacts)
        .where(eq(deskContacts.id, controlContactId));
      expect(controlContactAfter?.displayName).toBe("Control Customer");
      expect(controlContactAfter?.notes).toBe("Control note must stay");
      expect(controlContactAfter?.erasedAt).toBeNull();
      expect(
        await server.deps.db
          .select()
          .from(externalConversations)
          .where(eq(externalConversations.id, control.convId)),
      ).toHaveLength(1);
      expect(
        await server.deps.db
          .select()
          .from(externalMessages)
          .where(eq(externalMessages.conversationId, control.convId)),
      ).toHaveLength(1);
      expect(
        await server.deps.db.select().from(deskFacts).where(eq(deskFacts.conversationId, control.convId)),
      ).toHaveLength(1);
      expect(
        await server.deps.db.select().from(deskTurns).where(eq(deskTurns.conversationId, control.convId)),
      ).toHaveLength(1);
      expect(
        await server.deps.db.select().from(deskIntents).where(eq(deskIntents.conversationId, control.convId)),
      ).toHaveLength(1);
      const [controlDecisionAfter] = await server.deps.db
        .select()
        .from(decisionItems)
        .where(eq(decisionItems.id, control.decisionId));
      expect(controlDecisionAfter?.title).toBe("Handoff Control Customer");
      const [controlEventAfter] = await server.deps.db
        .select()
        .from(domainEvents)
        .where(eq(domainEvents.id, control.eventId));
      expect(controlEventAfter?.payload.text).toBe("Control Customer");

      expect((await call(t.admin, "DELETE", `${t.w}/desk/contacts/${targetId}`)).status).toBe(404);
      expect((await call(t.admin, "GET", `${t.w}/desk/contacts/${targetId}`)).status).toBe(404);
    },
    SERVER_TEST_MS,
  );

  test(
    "erases a single conversation without erasing the parent contact or sibling conversations",
    async () => {
      const t = await setupTeam("lgpdconv");
      const bridgeA = await createBridge(t.admin, t.w, {
        platform: "whatsapp",
        provider: "uazapi",
        label: "WA A",
        sectorId: t.sectorA,
      });
      const soloId = await seedContact(t.workspaceId, { displayName: "Solo Contact", notes: "Keep contact" });
      const soloIdentityId = await seedIdentity(t.workspaceId, soloId, {
        platform: "whatsapp",
        identityKind: "phone",
        identityValue: "5511970001111",
      });
      const targetConv = await seedConversationArtifacts(t.workspaceId, bridgeA, soloId, {
        actorId: t.admin.user.id,
        sectorId: t.sectorA,
        piiText: "Erase Only This Thread",
        email: "thread-only@example.com",
        phone: "+5511970001111",
      });
      const siblingConv = await seedConversationArtifacts(t.workspaceId, bridgeA, soloId, {
        actorId: t.admin.user.id,
        sectorId: t.sectorA,
        piiText: "Keep Sibling Thread",
        email: "sibling@example.com",
        phone: "+5511970002222",
      });
      const soloWiki = await seedWikiPage(t.workspaceId, t.admin.user.id, {
        slug: `solo-wiki-${t.tag}`,
        title: "Solo Derived",
        body: "Keep this page",
        untrusted: true,
        untrustedReason: `desk:${targetConv.convId}`,
      });

      const res = await call(t.admin, "DELETE", `${t.w}/desk/conversations/${targetConv.convId}`);
      expect(res.status).toBe(200);
      const report = res.body as DeskLgpdErasureReport;
      expect(report).toMatchObject({
        scope: "conversation",
        targetId: targetConv.convId,
        conversationsDeleted: 1,
        messagesDeleted: 1,
        attachmentsRemoved: 1,
        factsDeleted: 1,
        turnsDeleted: 1,
        turnAttemptsDeleted: 1,
        intentsDeleted: 1,
        identitiesDeleted: 0,
        decisionsRedacted: 1,
        eventsRedacted: 1,
        flaggedWikiPageIds: [soloWiki],
      });

      expect(await server.deps.blobs.get(targetConv.blobKey)).toBeNull();
      expect(
        await server.deps.db
          .select()
          .from(externalConversations)
          .where(eq(externalConversations.id, targetConv.convId)),
      ).toHaveLength(0);
      const [redactedDec] = await server.deps.db
        .select()
        .from(decisionItems)
        .where(eq(decisionItems.id, targetConv.decisionId));
      expect(redactedDec?.title).toBe(ERASURE_MARKER);
      const [redactedEv] = await server.deps.db
        .select()
        .from(domainEvents)
        .where(eq(domainEvents.id, targetConv.eventId));
      expect(redactedEv?.payload.marker).toBe(ERASURE_MARKER);
      const [auditEv] = await server.deps.db
        .select()
        .from(domainEvents)
        .where(eq(domainEvents.id, report.auditEventId));
      expect(auditEv?.type).toBe(ERASURE_EVENT);
      expect(auditEv?.subjectKind).toBe("desk_conversation");
      expect(auditEv?.subjectId).toBe(targetConv.convId);

      const [soloAfter] = await server.deps.db.select().from(deskContacts).where(eq(deskContacts.id, soloId));
      expect(soloAfter?.displayName).toBe("Solo Contact");
      expect(soloAfter?.notes).toBe("Keep contact");
      expect(soloAfter?.erasedAt).toBeNull();
      expect(
        await server.deps.db
          .select()
          .from(deskContactIdentities)
          .where(and(eq(deskContactIdentities.id, soloIdentityId))),
      ).toHaveLength(1);
      expect(await server.deps.blobs.get(siblingConv.blobKey)).not.toBeNull();
      expect(
        await server.deps.db
          .select()
          .from(externalConversations)
          .where(eq(externalConversations.id, siblingConv.convId)),
      ).toHaveLength(1);
      const [soloWikiAfter] = await server.deps.db
        .select()
        .from(knowledgePages)
        .where(eq(knowledgePages.id, soloWiki));
      expect(soloWikiAfter?.deletedAt).toBeNull();

      expect((await call(t.admin, "DELETE", `${t.w}/desk/conversations/${targetConv.convId}`)).status).toBe(
        404,
      );
    },
    SERVER_TEST_MS,
  );
});

describe("desk contacts Round 1 regression fixes", () => {
  test(
    "enforces reverse-order and ownership checks on merge reversal (A -> B -> C, D -> B, stolen record)",
    async () => {
      const t = await setupTeam("revord");
      const bridge = await createBridge(t.admin, t.w, {
        platform: "whatsapp",
        provider: "uazapi",
        label: "WA Rev",
        sectorId: t.sectorA,
      });
      const cA = await seedContact(t.workspaceId, { displayName: "A" });
      const cB = await seedContact(t.workspaceId, { displayName: "B" });
      const cC = await seedContact(t.workspaceId, { displayName: "C" });
      const cD = await seedContact(t.workspaceId, { displayName: "D" });
      const cX = await seedContact(t.workspaceId, { displayName: "X" });
      const idA = await seedIdentity(t.workspaceId, cA, {
        platform: "whatsapp",
        identityKind: "phone",
        identityValue: "5511911110001",
      });
      const convA = await seedConv(t.workspaceId, bridge, { contactId: cA });
      const adminMe = asMember(t.workspaceId, t.admin, "owner");

      const mAB = await confirmContactMerge(
        { db: server.deps.db, now: () => new Date("2026-06-02T10:00:00.000Z") },
        adminMe,
        { sourceContactId: cA, targetContactId: cB },
      );
      const mBC = await confirmContactMerge(
        { db: server.deps.db, now: () => new Date("2026-06-02T10:00:00.000Z") },
        adminMe,
        { sourceContactId: cB, targetContactId: cC },
      );

      const abWhileMerged = await call(t.admin, "POST", `${t.w}/desk/contacts/merges/${mAB.id}/revert`);
      expect(abWhileMerged.status).toBe(409);
      expect((abWhileMerged.body as { error?: { code?: string } }).error?.code).toBe(
        "contact.merge_not_revertible",
      );

      const revBC = await call(t.admin, "POST", `${t.w}/desk/contacts/merges/${mBC.id}/revert`);
      expect(revBC.status).toBe(200);

      const mDB = await confirmContactMerge(
        { db: server.deps.db, now: () => new Date("2026-06-02T10:05:00.000Z") },
        adminMe,
        { sourceContactId: cD, targetContactId: cB },
      );
      const abOutOfOrder = await call(t.admin, "POST", `${t.w}/desk/contacts/merges/${mAB.id}/revert`);
      expect(abOutOfOrder.status).toBe(409);
      expect((abOutOfOrder.body as { error?: { code?: string } }).error?.code).toBe(
        "contact.merge_out_of_order",
      );
      expect((await call(t.admin, "POST", `${t.w}/desk/contacts/merges/${mDB.id}/revert`)).status).toBe(200);

      await server.deps.db
        .update(deskContactIdentities)
        .set({ contactId: cX })
        .where(eq(deskContactIdentities.id, idA));
      const abStolen = await call(t.admin, "POST", `${t.w}/desk/contacts/merges/${mAB.id}/revert`);
      expect(abStolen.status).toBe(409);
      expect((abStolen.body as { error?: { code?: string } }).error?.code).toBe(
        "contact.merge_state_changed",
      );
      await server.deps.db
        .update(deskContactIdentities)
        .set({ contactId: cB })
        .where(eq(deskContactIdentities.id, idA));

      expect((await call(t.admin, "POST", `${t.w}/desk/contacts/merges/${mAB.id}/revert`)).status).toBe(200);
      const [idAAfter] = await server.deps.db
        .select({ contactId: deskContactIdentities.contactId })
        .from(deskContactIdentities)
        .where(eq(deskContactIdentities.id, idA));
      const [convAAfter] = await server.deps.db
        .select({ contactId: externalConversations.contactId })
        .from(externalConversations)
        .where(eq(externalConversations.id, convA));
      expect(idAAfter?.contactId).toBe(cA);
      expect(convAAfter?.contactId).toBe(cA);
    },
    SERVER_TEST_MS,
  );

  test(
    "erases transitive merge chains (A -> B -> C), flags resolution.wikiPageId, and ignores non-PII status keys",
    async () => {
      const t = await setupTeam("trans");
      const bridge = await createBridge(t.admin, t.w, {
        platform: "whatsapp",
        provider: "uazapi",
        label: "WA Trans",
        sectorId: t.sectorA,
      });
      const cA = await seedContact(t.workspaceId, { displayName: "Trans A", notes: "Note A" });
      const cB = await seedContact(t.workspaceId, { displayName: "Trans B", notes: "Note B" });
      const cC = await seedContact(t.workspaceId, { displayName: "Trans C", notes: "Note C" });
      await seedIdentity(t.workspaceId, cA, {
        platform: "plugin",
        identityKind: "handle",
        identityValue: "none",
        rawValue: "none",
      });
      const adminMe = asMember(t.workspaceId, t.admin, "owner");
      await confirmContactMerge(
        { db: server.deps.db, now: () => new Date("2026-06-03T10:00:00.000Z") },
        adminMe,
        { sourceContactId: cA, targetContactId: cB },
      );
      await confirmContactMerge(
        { db: server.deps.db, now: () => new Date("2026-06-03T10:01:00.000Z") },
        adminMe,
        { sourceContactId: cB, targetContactId: cC },
      );

      const convC = await seedConv(t.workspaceId, bridge, { contactId: cC });
      const wikiFromResolution = await seedWikiPage(t.workspaceId, t.admin.user.id, {
        slug: `res-wiki-${t.tag}`,
        title: "Decision Wiki",
        body: "Keep clean body",
      });
      await server.deps.db.insert(decisionItems).values({
        id: newId("dec"),
        workspaceId: t.workspaceId,
        sectorId: t.sectorA,
        kind: "knowledge_gap",
        status: "resolved",
        title: "Gap for Trans C",
        summary: "Summary",
        subjectKind: "desk_conversation",
        subjectId: convC,
        payload: { bridgeId: bridge.id, sectorId: t.sectorA },
        resolution: { choice: "approve", note: "Created page", wikiPageId: wikiFromResolution },
      });

      const unrelatedRelayId = newId("evt");
      const unrelatedDecId = newId("dec");
      await server.deps.db.insert(domainEvents).values({
        id: unrelatedRelayId,
        workspaceId: t.workspaceId,
        sectorId: t.sectorA,
        type: DESK_DECISION_RELAY_APPLIED,
        subjectKind: "decision_item",
        subjectId: unrelatedDecId,
        source: DESK_DECISION_RELAY_EFFECT_KIND,
        dedupeKey: deskDecisionRelayDedupeKey(unrelatedDecId),
        actor: { type: "person", id: t.admin.user.id },
        payload: {
          decisionId: unrelatedDecId,
          conversationId: "ecv_unrelated_other",
          bridgeId: bridge.id,
          replyStatus: "none",
          resumeStatus: "none",
        },
      });

      const res = await call(t.admin, "DELETE", `${t.w}/desk/contacts/${cC}`);
      expect(res.status).toBe(200);
      const report = res.body as DeskLgpdErasureReport;
      expect(report.flaggedWikiPageIds).toContain(wikiFromResolution);
      expect(report.eventsRedacted).toBe(0);

      const erased = await server.deps.db
        .select()
        .from(deskContacts)
        .where(inArray(deskContacts.id, [cA, cB, cC]));
      expect(erased).toHaveLength(3);
      for (const row of erased) {
        expect(row.displayName).toBeNull();
        expect(row.notes).toBeNull();
        expect(row.erasedAt).not.toBeNull();
      }
      const [unrelatedAfter] = await server.deps.db
        .select({ payload: domainEvents.payload })
        .from(domainEvents)
        .where(eq(domainEvents.id, unrelatedRelayId));
      expect(unrelatedAfter?.payload.redacted).toBeUndefined();
      expect(unrelatedAfter?.payload.replyStatus).toBe("none");
    },
    SERVER_TEST_MS,
  );

  test(
    "returns null without creating orphan contacts or identities when linking an erased conversation",
    async () => {
      const t = await setupTeam("latein");
      const bridge = await createBridge(t.admin, t.w, {
        platform: "whatsapp",
        provider: "uazapi",
        label: "WA Late",
        sectorId: t.sectorA,
      });
      const erasedConvId = newId("ecv");
      const input = {
        workspaceId: t.workspaceId,
        bridgeId: bridge.id,
        platform: "whatsapp" as const,
        conversationId: erasedConvId,
        externalKey: "chat:5511999998888",
        contactHandle: "5511999998888",
        contactName: "Erased Caller",
        senderAuthenticated: true,
        now: new Date(),
      };
      expect(await linkInboundDeskContact(server.deps.db, input)).toBeNull();
      expect(
        await server.deps.db.transaction((rawTx) =>
          resolveOrLinkInboundContactInTx(rawTx as unknown as Db, input),
        ),
      ).toBeNull();
      expect(
        await server.deps.db
          .select({ id: deskContacts.id })
          .from(deskContacts)
          .where(eq(deskContacts.workspaceId, t.workspaceId)),
      ).toHaveLength(0);
      expect(
        await server.deps.db
          .select({ id: deskContactIdentities.id })
          .from(deskContactIdentities)
          .where(eq(deskContactIdentities.workspaceId, t.workspaceId)),
      ).toHaveLength(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "records pending_retry on blob delete failure, retries cleanup, and preserves relay outcomes after redaction",
    async () => {
      const t = await setupTeam("blobrel");
      const bridge = await createBridge(t.admin, t.w, {
        platform: "whatsapp",
        provider: "uazapi",
        label: "WA Blob",
        sectorId: t.sectorA,
      });
      const contactId = await seedContact(t.workspaceId, { displayName: "Relay Victim" });
      const seeded = await seedConversationArtifacts(t.workspaceId, bridge, contactId, {
        actorId: t.admin.user.id,
        sectorId: t.sectorA,
        piiText: "Relay Victim",
        email: "relay-victim@example.com",
        phone: "+5511988881111",
      });

      const deliveredMsgId = newId("ems");
      const failedMsgId = newId("ems");
      await server.deps.db.insert(externalMessages).values([
        {
          id: deliveredMsgId,
          workspaceId: t.workspaceId,
          conversationId: seeded.convId,
          bridgeId: bridge.id,
          destinationEpoch: bridge.destinationEpoch,
          direction: "outbound",
          senderType: "person",
          senderId: t.admin.user.id,
          body: "Delivered reply",
          attachmentsJson: [],
          deliveryStatus: "delivered",
        },
        {
          id: failedMsgId,
          workspaceId: t.workspaceId,
          conversationId: seeded.convId,
          bridgeId: bridge.id,
          destinationEpoch: bridge.destinationEpoch,
          direction: "outbound",
          senderType: "person",
          senderId: t.admin.user.id,
          body: "Failed reply",
          attachmentsJson: [],
          deliveryStatus: "failed",
          deliveryError: "smtp failed for relay-victim@example.com",
        },
      ]);

      const decSkipped = newId("dec");
      const decBlocked = newId("dec");
      const decDelivered = newId("dec");
      const decFailed = newId("dec");
      const relayRows = [
        {
          id: newId("evt"),
          decId: decSkipped,
          payload: {
            decisionId: decSkipped,
            conversationId: seeded.convId,
            bridgeId: bridge.id,
            destinationEpoch: bridge.destinationEpoch,
            replyStatus: "skipped",
            replySkipReason: "bridge_sector_changed",
            resumeStatus: "none",
            contactEmail: "relay-victim@example.com",
          },
        },
        {
          id: newId("evt"),
          decId: decBlocked,
          payload: {
            decisionId: decBlocked,
            conversationId: seeded.convId,
            bridgeId: bridge.id,
            destinationEpoch: bridge.destinationEpoch,
            replyStatus: "none",
            resumeStatus: "blocked",
            resumeBlockReason: "access_denied",
            contactEmail: "relay-victim@example.com",
          },
        },
        {
          id: newId("evt"),
          decId: decDelivered,
          payload: {
            decisionId: decDelivered,
            conversationId: seeded.convId,
            bridgeId: bridge.id,
            destinationEpoch: bridge.destinationEpoch,
            replyStatus: "enqueued",
            messageId: deliveredMsgId,
            resumeStatus: "none",
          },
        },
        {
          id: newId("evt"),
          decId: decFailed,
          payload: {
            decisionId: decFailed,
            conversationId: seeded.convId,
            bridgeId: bridge.id,
            destinationEpoch: bridge.destinationEpoch,
            replyStatus: "enqueued",
            messageId: failedMsgId,
            resumeStatus: "none",
          },
        },
      ];
      await server.deps.db.insert(domainEvents).values(
        relayRows.map((row) => ({
          id: row.id,
          workspaceId: t.workspaceId,
          sectorId: t.sectorA,
          type: DESK_DECISION_RELAY_APPLIED,
          subjectKind: "decision_item" as const,
          subjectId: row.decId,
          source: DESK_DECISION_RELAY_EFFECT_KIND,
          dedupeKey: deskDecisionRelayDedupeKey(row.decId),
          actor: { type: "person" as const, id: t.admin.user.id },
          payload: row.payload,
        })),
      );

      let failDelete = true;
      const origDelete = server.deps.blobs.delete.bind(server.deps.blobs);
      server.deps.blobs.delete = async (key: string) => {
        if (failDelete && key === seeded.blobKey) throw new Error("blob storage unavailable");
        await origDelete(key);
      };
      let report: DeskLgpdErasureReport;
      try {
        const res = await call(t.admin, "DELETE", `${t.w}/desk/contacts/${contactId}`);
        expect(res.status).toBe(200);
        report = res.body as DeskLgpdErasureReport;
      } finally {
        server.deps.blobs.delete = origDelete;
      }
      expect(report.attachmentsRemoved).toBe(0);
      expect(await server.deps.blobs.get(seeded.blobKey)).not.toBeNull();

      const [pendingAudit] = await server.deps.db
        .select({ payload: domainEvents.payload })
        .from(domainEvents)
        .where(eq(domainEvents.id, report.auditEventId));
      expect(pendingAudit?.payload.blobCleanupStatus).toBe("pending_retry");
      expect(pendingAudit?.payload.pendingBlobKeys).toEqual([seeded.blobKey]);

      failDelete = false;
      const retry = await retryPendingLgpdBlobCleanups(server.deps, t.workspaceId);
      expect(retry).toEqual({ processedEvents: 1, removedBlobs: 1, remainingBlobs: 0 });
      expect(await server.deps.blobs.get(seeded.blobKey)).toBeNull();

      const [doneAudit] = await server.deps.db
        .select({ payload: domainEvents.payload })
        .from(domainEvents)
        .where(eq(domainEvents.id, report.auditEventId));
      expect(doneAudit?.payload.blobCleanupStatus).toBe("completed");
      expect(doneAudit?.payload.pendingBlobKeys).toEqual([]);
      expect(doneAudit?.payload.attachmentsRemoved).toBe(1);

      const redactedRelayEvents = await server.deps.db
        .select({ id: domainEvents.id, payload: domainEvents.payload })
        .from(domainEvents)
        .where(
          inArray(
            domainEvents.id,
            relayRows.map((row) => row.id),
          ),
        );
      for (const ev of redactedRelayEvents) {
        expect(ev.payload.redacted).toBe(true);
        expect(JSON.stringify(ev.payload)).not.toContain("relay-victim@example.com");
      }

      const outcomes = await listDeskDecisionRelayOutcomes(server.deps.db, t.workspaceId, [
        decSkipped,
        decBlocked,
        decDelivered,
        decFailed,
      ]);
      expect(outcomes.get(decSkipped)?.record.status).toBe("failed");
      expect(outcomes.get(decSkipped)?.record.detail).toBe("bridge_sector_changed");
      expect(outcomes.get(decBlocked)?.record.status).toBe("failed");
      expect(outcomes.get(decBlocked)?.record.detail).toBe("access_denied");
      expect(outcomes.get(decDelivered)?.record.status).toBe("succeeded");
      expect(outcomes.get(decDelivered)?.record.detail).toBeNull();
      expect(outcomes.get(decDelivered)?.deliveryStatus).toBe("delivered");
      expect(outcomes.get(decFailed)?.record.status).toBe("failed");
      expect(outcomes.get(decFailed)?.record.detail).toBe("erased_lgpd");
      expect(outcomes.get(decFailed)?.deliveryError).toBe("erased_lgpd");
    },
    SERVER_TEST_MS,
  );
});

describe("desk contacts Round 2 regression fixes", () => {
  test(
    "assigns strictly increasing confirmedAt under a frozen clock and enforces reverse-order revert",
    async () => {
      const t = await setupTeam("r2clock");
      const cA = await seedContact(t.workspaceId, { displayName: "A" });
      const cB = await seedContact(t.workspaceId, { displayName: "B" });
      const cC = await seedContact(t.workspaceId, { displayName: "C" });
      const adminMe = asMember(t.workspaceId, t.admin, "owner");
      const fixedNow = new Date("2026-06-15T12:00:00.000Z");
      const origNow = server.deps.now;
      let mAC: DeskContactMergeDto;
      let mBC: DeskContactMergeDto;
      server.deps.now = () => fixedNow;
      try {
        mAC = await confirmContactMerge(server.deps, adminMe, { sourceContactId: cA, targetContactId: cC });
        mBC = await confirmContactMerge(server.deps, adminMe, { sourceContactId: cB, targetContactId: cC });
      } finally {
        server.deps.now = origNow;
      }

      expect(mAC.confirmedAt).not.toBeNull();
      expect(mBC.confirmedAt).not.toBeNull();
      expect(Date.parse(mBC.confirmedAt as string)).toBeGreaterThan(Date.parse(mAC.confirmedAt as string));

      const revACFirst = await call(t.admin, "POST", `${t.w}/desk/contacts/merges/${mAC.id}/revert`);
      expect(revACFirst.status).toBe(409);
      expect((revACFirst.body as { error?: { code?: string } }).error?.code).toBe(
        "contact.merge_out_of_order",
      );

      expect((await call(t.admin, "POST", `${t.w}/desk/contacts/merges/${mBC.id}/revert`)).status).toBe(200);
      expect((await call(t.admin, "POST", `${t.w}/desk/contacts/merges/${mAC.id}/revert`)).status).toBe(200);
    },
    SERVER_TEST_MS,
  );

  test(
    "rejects erasing a merged source contact while keeping records intact and target erasure working",
    async () => {
      const t = await setupTeam("r2src");
      const bridge = await createBridge(t.admin, t.w, {
        platform: "whatsapp",
        provider: "uazapi",
        label: "WA R2",
        sectorId: t.sectorA,
      });
      const cA = await seedContact(t.workspaceId, { displayName: "Merged Src" });
      const cB = await seedContact(t.workspaceId, { displayName: "Active Tgt" });
      const idA = await seedIdentity(t.workspaceId, cA, {
        platform: "whatsapp",
        identityKind: "phone",
        identityValue: "5511966660001",
      });
      const convA = await seedConv(t.workspaceId, bridge, { contactId: cA });
      const adminMe = asMember(t.workspaceId, t.admin, "owner");
      const merged = await confirmContactMerge(server.deps, adminMe, {
        sourceContactId: cA,
        targetContactId: cB,
      });

      const eraseSrc = await call(t.admin, "DELETE", `${t.w}/desk/contacts/${cA}`);
      expect(eraseSrc.status).toBe(409);
      expect((eraseSrc.body as { error?: { code?: string } }).error?.code).toBe(
        "contact.erasure_merged_source",
      );

      const contactsAfter = await server.deps.db
        .select()
        .from(deskContacts)
        .where(inArray(deskContacts.id, [cA, cB]));
      expect(contactsAfter.every((row) => row.erasedAt === null)).toBe(true);
      expect(contactsAfter.find((row) => row.id === cA)?.mergedIntoContactId).toBe(cB);
      const [idAfter] = await server.deps.db
        .select({ contactId: deskContactIdentities.contactId })
        .from(deskContactIdentities)
        .where(eq(deskContactIdentities.id, idA));
      const [convAfter] = await server.deps.db
        .select({ contactId: externalConversations.contactId })
        .from(externalConversations)
        .where(eq(externalConversations.id, convA));
      expect(idAfter?.contactId).toBe(cB);
      expect(convAfter?.contactId).toBe(cB);

      expect((await call(t.admin, "POST", `${t.w}/desk/contacts/merges/${merged.id}/revert`)).status).toBe(
        200,
      );
      await confirmContactMerge(server.deps, adminMe, { sourceContactId: cA, targetContactId: cB });
      expect((await call(t.admin, "DELETE", `${t.w}/desk/contacts/${cB}`)).status).toBe(200);
    },
    SERVER_TEST_MS,
  );

  test(
    "cancels erased pending desk decisions and rejects subsequent resolve attempts",
    async () => {
      const t = await setupTeam("r2dec");
      const bridge = await createBridge(t.admin, t.w, {
        platform: "whatsapp",
        provider: "uazapi",
        label: "WA Dec",
        sectorId: t.sectorA,
      });
      const contactId = await seedContact(t.workspaceId, { displayName: "Pending Victim" });
      const convId = await seedConv(t.workspaceId, bridge, { contactId });
      const decisionId = newId("dec");
      await server.deps.db.insert(decisionItems).values({
        id: decisionId,
        workspaceId: t.workspaceId,
        sectorId: t.sectorA,
        kind: "desk_handoff",
        status: "pending",
        title: "Pending handoff",
        summary: "Customer asked for human",
        subjectKind: "desk_conversation",
        subjectId: convId,
        payload: { bridgeId: bridge.id, sectorId: t.sectorA, conversationId: convId },
      });

      expect((await call(t.admin, "DELETE", `${t.w}/desk/conversations/${convId}`)).status).toBe(200);
      const [erased] = await server.deps.db
        .select()
        .from(decisionItems)
        .where(eq(decisionItems.id, decisionId));
      expect(erased?.status).toBe("canceled");
      expect(erased?.title).toBe(ERASURE_MARKER);
      expect(erased?.resolution).toBeNull();

      const resolveRes = await call(t.admin, "POST", `${t.w}/decisions/${decisionId}/resolve`, {
        choice: "approve",
        note: "Should not persist",
        desk: { replyCustomer: { text: "Should not send" } },
      });
      expect(resolveRes.status).toBe(409);
      const [afterAttempt] = await server.deps.db
        .select()
        .from(decisionItems)
        .where(eq(decisionItems.id, decisionId));
      expect(afterAttempt?.status).toBe("canceled");
      expect(afterAttempt?.resolution).toBeNull();
    },
    SERVER_TEST_MS,
  );

  test(
    "skips delayed outcome and consult consumers when conversation is erased or source event is redacted",
    async () => {
      const t = await setupTeam("r2delay");
      const bridge = await createBridge(t.admin, t.w, {
        platform: "whatsapp",
        provider: "uazapi",
        label: "WA Delay",
        sectorId: t.sectorA,
      });
      const contactId = await seedContact(t.workspaceId, { displayName: "Delayed Victim" });
      const erasedConvId = await seedConv(t.workspaceId, bridge, { contactId });
      const liveConvId = await seedConv(t.workspaceId, bridge, { contactId });
      const makeEvent = (
        id: string,
        type: string,
        convId: string,
        extra: Record<string, unknown>,
      ): BusEvent => ({
        id,
        workspaceId: t.workspaceId,
        sectorId: t.sectorA,
        type,
        subjectKind: "desk_conversation",
        subjectId: convId,
        actor: null,
        source: `desk:${bridge.id}`,
        untrusted: true,
        occurredAt: new Date("2026-06-15T12:00:00.000Z").toISOString(),
        attempt: 1,
        dedupeKey: null,
        payload: { bridgeId: bridge.id, ...extra },
      });

      const erasedHandoff = makeEvent(newId("evt"), DESK_HANDOFF_REQUESTED, erasedConvId, {
        reason: "human",
        summary: "Late handoff",
      });
      const erasedGap = makeEvent(newId("evt"), DESK_KNOWLEDGE_GAP, erasedConvId, {
        question: "Late gap question",
        summary: "Late gap",
      });
      const erasedConsult = makeEvent(newId("evt"), DESK_TEAM_CONSULT_REQUESTED, erasedConvId, {
        question: "Late consult question",
        summary: "Late consult",
      });

      expect((await call(t.admin, "DELETE", `${t.w}/desk/conversations/${erasedConvId}`)).status).toBe(200);

      const outcomes = deskOutcomes(server.deps, {} as T.ProcessLaunchPort);
      await outcomes.handle(erasedHandoff);
      await outcomes.handle(erasedGap);
      await handleDeskTeamConsultRequested(server.deps, erasedConsult);

      const redactedHandoff = makeEvent(newId("evt"), DESK_HANDOFF_REQUESTED, liveConvId, {
        reason: "human",
        summary: "Redacted handoff",
      });
      const redactedGap = makeEvent(newId("evt"), DESK_KNOWLEDGE_GAP, liveConvId, {
        question: "Redacted gap question",
        summary: "Redacted gap",
      });
      const redactedConsult = makeEvent(newId("evt"), DESK_TEAM_CONSULT_REQUESTED, liveConvId, {
        question: "Redacted consult question",
        summary: "Redacted consult",
      });
      await server.deps.db.insert(domainEvents).values(
        [redactedHandoff, redactedGap, redactedConsult].map((ev) => ({
          id: ev.id,
          workspaceId: ev.workspaceId,
          sectorId: ev.sectorId,
          type: ev.type,
          subjectKind: ev.subjectKind,
          subjectId: ev.subjectId,
          actor: null,
          source: ev.source,
          untrusted: true,
          payload: { ...ev.payload, redacted: true },
        })),
      );

      await outcomes.handle(redactedHandoff);
      await outcomes.handle(redactedGap);
      await handleDeskTeamConsultRequested(server.deps, redactedConsult);

      const created = await server.deps.db
        .select({ id: decisionItems.id })
        .from(decisionItems)
        .where(
          and(
            eq(decisionItems.workspaceId, t.workspaceId),
            inArray(decisionItems.subjectId, [erasedConvId, liveConvId]),
          ),
        );
      expect(created).toHaveLength(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "skips persisting desk notifications when erasure commits right before the notification transaction",
    async () => {
      const t = await setupTeam("r3notify");
      const bridge = await createBridge(t.admin, t.w, {
        platform: "whatsapp",
        provider: "uazapi",
        label: "WA Notify Race",
        sectorId: t.sectorA,
      });

      const cases: readonly {
        name: string;
        type: string;
        payload: Record<string, unknown>;
        run: (deps: typeof server.deps, ev: BusEvent) => Promise<void>;
      }[] = [
        {
          name: "handoff",
          type: DESK_HANDOFF_REQUESTED,
          payload: { reason: "customer_request", summary: "Private handoff summary" },
          run: (deps, ev) => deskOutcomes(deps, {} as T.ProcessLaunchPort).handle(ev),
        },
        {
          name: "gap",
          type: DESK_KNOWLEDGE_GAP,
          payload: { question: "Private gap question", summary: "Private gap summary" },
          run: (deps, ev) => deskOutcomes(deps, {} as T.ProcessLaunchPort).handle(ev),
        },
        {
          name: "consult",
          type: DESK_TEAM_CONSULT_REQUESTED,
          payload: { question: "Private consult question", summary: "Private consult summary" },
          run: (deps, ev) => handleDeskTeamConsultRequested(deps, ev),
        },
      ];

      for (const item of cases) {
        const convId = await seedConv(t.workspaceId, bridge, {
          contactName: `Secret ${item.name}`,
          contactHandle: `551197777000${cases.indexOf(item)}`,
        });
        const eventId = newId("evt");
        const ev: BusEvent = {
          id: eventId,
          workspaceId: t.workspaceId,
          sectorId: t.sectorA,
          type: item.type,
          subjectKind: "desk_conversation",
          subjectId: convId,
          payload: { bridgeId: bridge.id, ...item.payload },
          actor: null,
          untrusted: true,
          source: `desk:${bridge.id}`,
          occurredAt: new Date("2026-06-21T12:00:00.000Z").toISOString(),
          dedupeKey: null,
          attempt: 1,
        };
        await server.deps.db.insert(domainEvents).values({
          id: ev.id,
          workspaceId: ev.workspaceId,
          sectorId: ev.sectorId,
          type: ev.type,
          subjectKind: ev.subjectKind,
          subjectId: ev.subjectId,
          actor: null,
          source: ev.source,
          untrusted: true,
          payload: ev.payload,
        });

        let txCount = 0;
        let erased = false;
        const racingDb = new Proxy(server.deps.db, {
          get(target, prop, receiver) {
            if (prop === "transaction") {
              return async (...args: Parameters<Db["transaction"]>) => {
                txCount += 1;
                if (txCount === 2 && !erased) {
                  erased = true;
                  const del = await call(t.admin, "DELETE", `${t.w}/desk/conversations/${convId}`);
                  expect(del.status).toBe(200);
                }
                return target.transaction(...args);
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        const racingDeps = { ...server.deps, db: racingDb };
        await item.run(racingDeps, ev);
        expect(erased).toBe(true);

        const rows = await server.deps.db
          .select({ id: notifications.id, groupKey: notifications.groupKey })
          .from(notifications)
          .where(
            and(
              eq(notifications.workspaceId, t.workspaceId),
              inArray(notifications.groupKey, [`desk_handoff:${convId}`, `desk_gap:${convId}`]),
            ),
          );
        expect(rows).toHaveLength(0);
      }
    },
    SERVER_TEST_MS,
  );
});
