import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { ProcessLaunchPort } from "@vanr/contract";
import { DEFAULT_SETTINGS } from "@vanr/core/notify-rules";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import { type ScriptedDesk, scriptedDesk, seedDeskSector } from "../../test/desk-kit";
import { SERVER_TEST_MS, settle, signedIn, startTestServer, waitFor } from "../../test/harness";
import { call, ws } from "../../test/route-calls";
import { memberOf, seedWorkspace } from "../../test/seed";
import { toBusEvent } from "../events/bus";
import {
  configureDeskLimitsForTest,
  recoverPendingDeskDeliveries,
  toDeskMessage,
} from "../integrations/desk-bridges";
import { bindDeskRuntime, resetDeskRuntimeForTest } from "../integrations/desk-compiler";
import { resendMailer } from "../mailer";
import { seesNotificationIssue } from "../notify/access";
import { drainDeliveries } from "../notify/delivery";
import { countsFor, listNotifications, notificationTick } from "../notify/notifications";
import type { RunningServer } from "../server";
import { DEFAULT_DESK_GAP_REPLY, DEFAULT_DESK_HANDOFF_REPLY } from "./context";
import {
  DESK_DELIVERY_FAILED_SLA_MS,
  DESK_GAP_SLA_MS,
  DESK_HANDOFF_SLA_MS,
  notifyDeskDeliveryFailed,
  notifyDeskGap,
  notifyDeskHandoff,
  resolveDeskNotificationRecipients,
} from "./notify";
import { deskOutcomes } from "./outcomes";

const {
  externalConversations,
  externalMessages,
  notificationDeliveries,
  notifications,
  notificationSettings,
  sectorMembers,
} = schema;

let clock = new Date("2026-12-29T15:00:00Z");
let server: RunningServer;
let model: ScriptedDesk;
let outboundStatus = 200;
const outboundBodies: string[] = [];

const fakeFetch: typeof fetch = Object.assign(
  async (_url: string | URL | Request, init?: RequestInit) => {
    if (typeof init?.body === "string") outboundBodies.push(init.body);
    return Response.json({ ok: outboundStatus < 400 }, { status: outboundStatus });
  },
  { preconnect: () => {} },
);

beforeAll(async () => {
  server = await startTestServer({
    now: () => clock,
    fetchExternal: fakeFetch,
    env: { ALLOW_PRIVATE_NETWORKS: "true", ALLOW_PLAINTEXT_INTEGRATIONS: "true" },
  });
  model = scriptedDesk();
  bindDeskRuntime(server.deps, { model: model.port });
}, SERVER_TEST_MS);

afterAll(async () => {
  resetDeskRuntimeForTest(server.deps);
  await server.stop();
}, SERVER_TEST_MS);

beforeEach(() => {
  clock = new Date("2026-12-29T15:00:00Z");
  outboundStatus = 200;
  outboundBodies.length = 0;
  configureDeskLimitsForTest({ outboundRetryDelayMs: 0, outboundClaimLeaseMs: 1_000, maxAttempts: 1 });
});

let seq = 0;
async function setupDeskTeam(opts?: {
  withSector?: boolean;
  withLead?: boolean;
  assigned?: "member" | "lead";
}) {
  const n = ++seq;
  const owner = await signedIn(server, "Owner", `owner${n}@desk-notify.test`);
  const { workspaceId } = await seedWorkspace(server, owner);
  const admin = await memberOf(server, workspaceId, "Admin", `admin${n}@desk-notify.test`, "admin");
  const lead = await memberOf(server, workspaceId, "Lead", `lead${n}@desk-notify.test`);
  const member = await memberOf(server, workspaceId, "Member", `member${n}@desk-notify.test`);
  const outsider = await memberOf(server, workspaceId, "Outsider", `outsider${n}@desk-notify.test`);

  const sectorId = opts?.withSector === false ? null : await seedDeskSector(server, workspaceId);
  if (sectorId) {
    if (opts?.withLead !== false) {
      await server.deps.db
        .insert(sectorMembers)
        .values({ workspaceId, sectorId, userId: lead.user.id, role: "lead" });
    }
    await server.deps.db
      .insert(sectorMembers)
      .values({ workspaceId, sectorId, userId: member.user.id, role: "member" });
  }

  const w = ws(workspaceId);
  const created = await call(owner, "POST", `${w}/desk/bridges`, {
    platform: "whatsapp",
    provider: "uazapi",
    label: `Bridge ${n}`,
    baseUrl: "https://uaz.example",
    apiToken: `tok-${n}`,
    audienceMode: "open",
    autoReplyEnabled: true,
    ...(sectorId ? { sectorId } : {}),
  });
  expect(created.status).toBe(201);
  const bridgeId = created.body.bridge.id as string;
  const hook = created.body.tokenizedWebhookUrl as string;

  const conversationId = newId("ecv");
  const assignedUserId =
    opts?.assigned === "member" ? member.user.id : opts?.assigned === "lead" ? lead.user.id : null;
  await server.deps.db.insert(externalConversations).values({
    id: conversationId,
    workspaceId,
    bridgeId,
    platform: "whatsapp",
    destinationEpoch: 1,
    externalKey: `chat:5511900000${n}`,
    contactName: `Cliente ${n}`,
    contactHandle: `5511900000${n}`,
    assignedUserId,
  });

  return {
    workspaceId,
    w,
    sectorId,
    bridgeId,
    hook,
    conversationId,
    owner,
    admin,
    lead,
    member,
    outsider,
  };
}

describe("desk notifications & ACL recipient resolution", () => {
  test(
    "resolves recipients in strict hierarchy: assigned user -> sector leads -> admins (fail-closed)",
    async () => {
      const assigned = await setupDeskTeam({ assigned: "member" });
      expect(
        await resolveDeskNotificationRecipients(
          server.deps.db,
          assigned.workspaceId,
          assigned.conversationId,
        ),
      ).toMatchObject({
        tier: "assignee",
        userIds: [assigned.member.user.id],
      });

      const sectorLead = await setupDeskTeam({ withLead: true });
      expect(
        await resolveDeskNotificationRecipients(
          server.deps.db,
          sectorLead.workspaceId,
          sectorLead.conversationId,
        ),
      ).toMatchObject({
        tier: "sector_lead",
        userIds: [sectorLead.lead.user.id],
      });

      const noLead = await setupDeskTeam({ withLead: false });
      const noLeadTarget = await resolveDeskNotificationRecipients(
        server.deps.db,
        noLead.workspaceId,
        noLead.conversationId,
      );
      expect(noLeadTarget?.tier).toBe("admin");
      expect(noLeadTarget?.userIds.sort()).toEqual([noLead.owner.user.id, noLead.admin.user.id].sort());

      const unboundWithAssigned = await setupDeskTeam({ withSector: false, assigned: "member" });
      const unboundTarget = await resolveDeskNotificationRecipients(
        server.deps.db,
        unboundWithAssigned.workspaceId,
        unboundWithAssigned.conversationId,
      );
      expect(unboundTarget?.tier).toBe("admin");
      expect(unboundTarget?.userIds).not.toContain(unboundWithAssigned.member.user.id);
      expect(unboundTarget?.userIds.sort()).toEqual(
        [unboundWithAssigned.owner.user.id, unboundWithAssigned.admin.user.id].sort(),
      );
    },
    SERVER_TEST_MS,
  );

  test(
    "dedupes desk notifications durably via groupKey and dedupeToken without coupling to internal chat messages",
    async () => {
      const t = await setupDeskTeam({ withLead: true });

      const firstRecipients = await notifyDeskHandoff(server.deps, {
        workspaceId: t.workspaceId,
        conversationId: t.conversationId,
        bridgeId: t.bridgeId,
        sectorId: t.sectorId,
        decisionId: "dec_1",
        eventId: "dev_h1",
        reason: "customer_request",
        summary: "Cliente pediu suporte humano",
      });
      expect(firstRecipients).toEqual([t.lead.user.id]);

      await notifyDeskHandoff(server.deps, {
        workspaceId: t.workspaceId,
        conversationId: t.conversationId,
        bridgeId: t.bridgeId,
        sectorId: t.sectorId,
        decisionId: "dec_1",
        eventId: "dev_h1",
        reason: "customer_request",
        summary: "Cliente pediu suporte humano",
      });

      const rowsAfterReplay = await server.deps.db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.workspaceId, t.workspaceId),
            eq(notifications.userId, t.lead.user.id),
            eq(notifications.groupKey, `desk_handoff:${t.conversationId}`),
          ),
        );
      expect(rowsAfterReplay).toHaveLength(1);
      expect(rowsAfterReplay[0]).toMatchObject({
        kind: "desk_handoff",
        reason: "desk_handoff",
        tab: "action_needed",
        critical: true,
        count: 1,
        remindAt: new Date(clock.getTime() + DESK_HANDOFF_SLA_MS),
      });
      expect(rowsAfterReplay[0]?.source).toMatchObject({
        conversationId: t.conversationId,
        bridgeId: t.bridgeId,
        sectorId: t.sectorId,
        decisionId: "dec_1",
      });
      expect(rowsAfterReplay[0]?.source.messageId).toBeUndefined();

      await server.deps.db
        .update(notifications)
        .set({ doneAt: clock })
        .where(eq(notifications.id, rowsAfterReplay[0]?.id ?? ""));

      await notifyDeskHandoff(server.deps, {
        workspaceId: t.workspaceId,
        conversationId: t.conversationId,
        bridgeId: t.bridgeId,
        sectorId: t.sectorId,
        decisionId: "dec_1",
        eventId: "dev_h1",
        reason: "customer_request",
        summary: "Replay after done must stay done",
      });
      const [stillDone] = await server.deps.db
        .select()
        .from(notifications)
        .where(eq(notifications.id, rowsAfterReplay[0]?.id ?? ""));
      expect(stillDone?.doneAt).not.toBeNull();

      await notifyDeskHandoff(server.deps, {
        workspaceId: t.workspaceId,
        conversationId: t.conversationId,
        bridgeId: t.bridgeId,
        sectorId: t.sectorId,
        decisionId: "dec_2",
        eventId: "dev_h2",
        reason: "out_of_scope",
        summary: "Novo pedido fora de escopo",
      });
      const [reopened] = await server.deps.db
        .select()
        .from(notifications)
        .where(eq(notifications.id, rowsAfterReplay[0]?.id ?? ""));
      expect(reopened?.doneAt).toBeNull();
      expect(reopened?.count).toBe(1);
      expect(reopened?.critical).toBe(false);
      expect(reopened?.source.decisionId).toBe("dec_2");

      await notifyDeskGap(server.deps, {
        workspaceId: t.workspaceId,
        conversationId: t.conversationId,
        bridgeId: t.bridgeId,
        sectorId: t.sectorId,
        decisionId: "dec_g1",
        eventId: "dev_g1",
        question: "Vocês aceitam PIX?",
        summary: "Não está no FAQ",
      });
      await notifyDeskGap(server.deps, {
        workspaceId: t.workspaceId,
        conversationId: t.conversationId,
        bridgeId: t.bridgeId,
        sectorId: t.sectorId,
        decisionId: "dec_g2",
        eventId: "dev_g2",
        question: "Qual o horário de sábado?",
        summary: "Não está no FAQ",
      });
      const [gapRow] = await server.deps.db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.workspaceId, t.workspaceId),
            eq(notifications.userId, t.lead.user.id),
            eq(notifications.groupKey, `desk_gap:${t.conversationId}`),
          ),
        );
      expect(gapRow).toMatchObject({
        kind: "desk_gap",
        tab: "action_needed",
        critical: false,
        count: 2,
        remindAt: new Date(clock.getTime() + DESK_GAP_SLA_MS),
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "revoking sector membership hides desk notifications and skips out-of-app delivery",
    async () => {
      const t = await setupDeskTeam({ withLead: true });
      await server.deps.db.insert(notificationSettings).values({
        workspaceId: t.workspaceId,
        userId: t.lead.user.id,
        settings: {
          ...DEFAULT_SETTINGS,
          emailDelayMinutes: 5,
          push: false,
          kinds: { desk_delivery_failed: { email: true } },
        },
      });
      let mailsSent = 0;
      const prevMailer = server.deps.mailer;
      server.deps.mailer = resendMailer("k", "n@example.com", {
        fetch: Object.assign(
          async () => {
            mailsSent++;
            return Response.json({ id: "m1" });
          },
          { preconnect: () => {} },
        ),
      });
      try {
        await notifyDeskDeliveryFailed(server.deps, {
          workspaceId: t.workspaceId,
          conversationId: t.conversationId,
          bridgeId: t.bridgeId,
          messageId: "ems_fail_1",
          attempt: 1,
          status: "failed",
          error: "HTTP 400",
        });

        const visibleBefore = await listNotifications(server.deps.db, {
          workspaceId: t.workspaceId,
          userId: t.lead.user.id,
          filter: "action_needed",
          limit: 20,
          now: clock,
        });
        expect(visibleBefore.items).toHaveLength(1);
        expect(visibleBefore.items[0]).toMatchObject({
          kind: "desk_delivery_failed",
          tab: "action_needed",
          critical: true,
          remindAt: new Date(clock.getTime() + DESK_DELIVERY_FAILED_SLA_MS).toISOString(),
        });

        await server.deps.db
          .delete(sectorMembers)
          .where(and(eq(sectorMembers.workspaceId, t.workspaceId), eq(sectorMembers.userId, t.lead.user.id)));

        const visibleAfter = await listNotifications(server.deps.db, {
          workspaceId: t.workspaceId,
          userId: t.lead.user.id,
          filter: "all",
          limit: 20,
          now: clock,
        });
        expect(visibleAfter.items).toHaveLength(0);
        expect((await countsFor(server.deps.db, t.workspaceId, t.lead.user.id, clock)).actionNeeded).toBe(0);

        const [nRow] = await server.deps.db
          .select()
          .from(notifications)
          .where(and(eq(notifications.workspaceId, t.workspaceId), eq(notifications.userId, t.lead.user.id)));
        if (!nRow) throw new Error("expected notification row");
        clock = new Date(clock.getTime() + 6 * 60_000);
        expect(await drainDeliveries(server.deps)).toBe(0);
        expect(mailsSent).toBe(0);
        const deliveries = await server.deps.db
          .select()
          .from(notificationDeliveries)
          .where(eq(notificationDeliveries.notificationId, nRow.id));
        expect(deliveries.some((d) => d.status === "skipped" && d.note === "desk_access")).toBe(true);
      } finally {
        server.deps.mailer = prevMailer;
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "end-to-end: handoff/gap without text send visible fallback, outcomes notify lead once, and delivery failure notifies lead",
    async () => {
      const t = await setupDeskTeam({ withLead: true });
      const patch = await call(t.owner, "PATCH", `${t.w}/desk/bridges/${t.bridgeId}`, {
        deskConfig: {
          debounceMs: 0,
          tools: ["handoff_human"],
        },
      });
      expect(patch.status).toBe(200);

      const hookRes = await fetch(t.hook, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          message: {
            messageid: `uaz-silent-handoff-${seq}`,
            chatid: "5511987654321@s.whatsapp.net",
            sender: "5511987654321",
            text: "[[handoff:customer_request:Quero falar com gerente]]",
          },
        }),
      });
      expect(hookRes.status).toBe(202);
      const cid = ((await hookRes.json()) as { conversationId: string }).conversationId;
      await settle(server);

      await waitFor(async () => {
        const list = await listNotifications(server.deps.db, {
          workspaceId: t.workspaceId,
          userId: t.lead.user.id,
          filter: "action_needed",
          limit: 10,
          now: clock,
        });
        return list.items.some((n) => n.kind === "desk_handoff" && n.source.conversationId === cid);
      });

      const outMsgs = await server.deps.db
        .select()
        .from(externalMessages)
        .where(and(eq(externalMessages.conversationId, cid), eq(externalMessages.direction, "outbound")));
      expect(outMsgs).toHaveLength(1);
      expect(outMsgs[0]?.body).toBe(DEFAULT_DESK_HANDOFF_REPLY);
      expect(outMsgs[0]?.deliveryStatus).toBe("sent");
      expect(outMsgs[0]?.deliveryPayloadJson?.isClosingReply).toBe(true);
      expect(outMsgs[0]?.deliveryPayloadJson?.closingBatchKey).toBe(outMsgs[0]?.runId ?? undefined);

      const gapRes = await fetch(t.hook, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          message: {
            messageid: `uaz-silent-gap-${seq}`,
            chatid: "5511912340000@s.whatsapp.net",
            sender: "5511912340000",
            text: "[[gap:Entregam no feriado?]]",
          },
        }),
      });
      expect(gapRes.status).toBe(202);
      const gapCid = ((await gapRes.json()) as { conversationId: string }).conversationId;
      await settle(server);
      await waitFor(async () => {
        const list = await listNotifications(server.deps.db, {
          workspaceId: t.workspaceId,
          userId: t.lead.user.id,
          filter: "action_needed",
          limit: 10,
          now: clock,
        });
        return list.items.some((n) => n.kind === "desk_gap" && n.source.conversationId === gapCid);
      });
      const gapOut = await server.deps.db
        .select()
        .from(externalMessages)
        .where(and(eq(externalMessages.conversationId, gapCid), eq(externalMessages.direction, "outbound")));
      expect(gapOut).toHaveLength(1);
      expect(gapOut[0]?.body).toBe(DEFAULT_DESK_GAP_REPLY);

      outboundStatus = 400;
      const failSend = await call(t.lead, "POST", `${t.w}/desk/conversations/${cid}/messages`, {
        direction: "outbound",
        body: "Oi, assumindo seu atendimento!",
      });
      expect(failSend.status).toBe(201);
      await settle(server);
      const failedList = await listNotifications(server.deps.db, {
        workspaceId: t.workspaceId,
        userId: t.lead.user.id,
        filter: "action_needed",
        limit: 20,
        now: clock,
      });
      const deliveryNotice = failedList.items.find(
        (n) => n.kind === "desk_delivery_failed" && n.source.conversationId === cid,
      );
      expect(deliveryNotice).toMatchObject({
        kind: "desk_delivery_failed",
        critical: true,
        tab: "action_needed",
      });

      const staleId = newId("ems");
      await server.deps.db.insert(externalMessages).values({
        id: staleId,
        workspaceId: t.workspaceId,
        conversationId: t.conversationId,
        bridgeId: t.bridgeId,
        destinationEpoch: 1,
        direction: "outbound",
        senderType: "person",
        body: "Crashed mid-send",
        deliveryStatus: "sending",
        deliveryClaimToken: "dcl_crashed",
        deliveryClaimedAt: new Date(clock.getTime() - 60_000),
      });
      await recoverPendingDeskDeliveries(server.deps, { forceExpired: true });
      const crashedList = await listNotifications(server.deps.db, {
        workspaceId: t.workspaceId,
        userId: t.lead.user.id,
        filter: "action_needed",
        limit: 20,
        now: clock,
      });
      expect(
        crashedList.items.some(
          (n) => n.kind === "desk_delivery_failed" && n.source.conversationId === t.conversationId,
        ),
      ).toBe(true);

      const noopLauncher: ProcessLaunchPort = {
        async launch() {
          return { ok: false, reason: "not_found" };
        },
      };
      const sub = deskOutcomes(server.deps, noopLauncher);
      const [ev] = await server.deps.db
        .select()
        .from(schema.domainEvents)
        .where(eq(schema.domainEvents.subjectId, cid));
      if (ev) {
        await sub.handle(toBusEvent(ev));
      }
      const [handoffNotice] = await server.deps.db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.workspaceId, t.workspaceId),
            eq(notifications.userId, t.lead.user.id),
            eq(notifications.groupKey, `desk_handoff:${cid}`),
          ),
        );
      expect(handoffNotice?.count).toBe(1);

      const [storedMsg] = await server.deps.db
        .select()
        .from(externalMessages)
        .where(eq(externalMessages.id, staleId));
      if (!storedMsg) throw new Error("expected storedMsg");
      const serialized = toDeskMessage({
        ...storedMsg,
        attachmentsJson: [
          {
            kind: "image",
            mediaStatus: "ready",
            storedMimeType: "image/jpeg",
            storedBlobToken: "dmb_secret_internal_token",
          },
        ],
      });
      expect(serialized.attachments[0]).toEqual({
        kind: "image",
        mediaStatus: "ready",
        storedMimeType: "image/jpeg",
      });
      expect("storedBlobToken" in (serialized.attachments[0] ?? {})).toBe(false);
    },
    SERVER_TEST_MS,
  );

  test(
    "manual retry failure on a new attempt reopens a completed delivery notification while replaying the same attempt dedupes",
    async () => {
      const t = await setupDeskTeam({ withLead: true });
      await notifyDeskDeliveryFailed(server.deps, {
        workspaceId: t.workspaceId,
        conversationId: t.conversationId,
        bridgeId: t.bridgeId,
        messageId: "ems_retry_1",
        attempt: 1,
        status: "failed",
        error: "HTTP 500",
      });
      const [first] = await server.deps.db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.workspaceId, t.workspaceId),
            eq(notifications.userId, t.lead.user.id),
            eq(notifications.groupKey, `desk_delivery_failed:${t.conversationId}`),
          ),
        );
      if (!first) throw new Error("expected first delivery failure notification");
      await server.deps.db.update(notifications).set({ doneAt: clock }).where(eq(notifications.id, first.id));

      await notifyDeskDeliveryFailed(server.deps, {
        workspaceId: t.workspaceId,
        conversationId: t.conversationId,
        bridgeId: t.bridgeId,
        messageId: "ems_retry_1",
        attempt: 2,
        status: "failed",
        error: "HTTP 502",
      });
      const [reopened] = await server.deps.db
        .select()
        .from(notifications)
        .where(eq(notifications.id, first.id));
      expect(reopened?.doneAt).toBeNull();
      expect(reopened?.count).toBe(1);
      expect(reopened?.latest).toEqual({ text: "HTTP 502" });

      await notifyDeskDeliveryFailed(server.deps, {
        workspaceId: t.workspaceId,
        conversationId: t.conversationId,
        bridgeId: t.bridgeId,
        messageId: "ems_retry_1",
        attempt: 2,
        status: "failed",
        error: "HTTP 502 replay",
      });
      const [replayed] = await server.deps.db
        .select()
        .from(notifications)
        .where(eq(notifications.id, first.id));
      expect(replayed?.count).toBe(1);
      expect(replayed?.latest).toEqual({ text: "HTTP 502" });
    },
    SERVER_TEST_MS,
  );

  test(
    "unexpected error escaping after sending transitions to ambiguous and notifies desk_delivery_failed",
    async () => {
      const t = await setupDeskTeam({ withLead: true });
      const msgId = newId("ems");
      await server.deps.db.insert(externalMessages).values({
        id: msgId,
        workspaceId: t.workspaceId,
        conversationId: t.conversationId,
        bridgeId: t.bridgeId,
        destinationEpoch: 1,
        direction: "outbound",
        senderType: "person",
        body: "Crash after sending",
        deliveryStatus: "pending",
        deliveryPayloadJson: { expectedVersion: 1, target: "55119000001" },
      });
      let txCall = 0;
      let failNextSelect = false;
      const crashDb = new Proxy(server.deps.db, {
        get(target, prop) {
          if (prop === "transaction") {
            return async (...args: Parameters<typeof server.deps.db.transaction>) => {
              txCall++;
              if (txCall === 2) {
                failNextSelect = true;
                throw "abort_now";
              }
              return target.transaction(...args);
            };
          }
          if (prop === "select" && failNextSelect) {
            failNextSelect = false;
            return () => {
              throw new Error("post_abort_db_boom");
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const tracked: Promise<unknown>[] = [];
      const deps = {
        ...server.deps,
        db: crashDb,
        runtime: {
          ...server.deps.runtime,
          track(work: Promise<unknown>) {
            tracked.push(work.catch(() => {}));
          },
        },
      };
      expect(await recoverPendingDeskDeliveries(deps, { forceExpired: true })).toBe(1);
      await Promise.all(tracked);

      const [after] = await server.deps.db
        .select()
        .from(externalMessages)
        .where(eq(externalMessages.id, msgId));
      expect([after?.deliveryStatus, after?.deliveryError]).toEqual([
        "ambiguous",
        "ambiguous_send_after_crash",
      ]);
      const list = await listNotifications(server.deps.db, {
        workspaceId: t.workspaceId,
        userId: t.lead.user.id,
        filter: "action_needed",
        limit: 20,
        now: clock,
      });
      expect(
        list.items.some(
          (n) =>
            n.kind === "desk_delivery_failed" &&
            n.source.conversationId === t.conversationId &&
            n.latest.text === "ambiguous_send_after_crash",
        ),
      ).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "fail-closed desk conversation reference check hides and skips malformed or missing conversationId",
    async () => {
      const t = await setupDeskTeam({ withLead: true });
      await server.deps.db.insert(notificationSettings).values({
        workspaceId: t.workspaceId,
        userId: t.lead.user.id,
        settings: {
          ...DEFAULT_SETTINGS,
          emailDelayMinutes: 0,
          push: false,
          kinds: { desk_handoff: { email: true } },
        },
      });
      const badRows = [
        { id: newId("ntf"), source: {} as Record<string, unknown> },
        { id: newId("ntf"), source: { conversationId: "" } as Record<string, unknown> },
        { id: newId("ntf"), source: { conversationId: 123 } as Record<string, unknown> },
      ];
      for (const bad of badRows) {
        await server.deps.db.insert(notifications).values({
          id: bad.id,
          workspaceId: t.workspaceId,
          userId: t.lead.user.id,
          kind: "desk_handoff",
          groupKey: `desk_handoff:bad:${bad.id}`,
          tab: "action_needed",
          reason: "desk_handoff",
          critical: true,
          source: bad.source,
          latest: { text: "bad" },
          createdAt: clock,
          updatedAt: clock,
        });
        await server.deps.db.insert(notificationDeliveries).values({
          id: newId("ndl"),
          workspaceId: t.workspaceId,
          userId: t.lead.user.id,
          notificationId: bad.id,
          channel: "email",
          dueAt: clock,
          createdAt: clock,
        });
      }
      const listed = await listNotifications(server.deps.db, {
        workspaceId: t.workspaceId,
        userId: t.lead.user.id,
        filter: "all",
        limit: 20,
        now: clock,
      });
      expect(listed.items).toHaveLength(0);
      expect((await countsFor(server.deps.db, t.workspaceId, t.lead.user.id, clock)).all).toBe(0);
      for (const bad of badRows) {
        expect(
          await seesNotificationIssue(server.deps.db, {
            workspaceId: t.workspaceId,
            userId: t.lead.user.id,
            kind: "desk_handoff",
            source: bad.source,
          }),
        ).toBe(false);
      }
      expect(await drainDeliveries(server.deps)).toBe(0);
      for (const bad of badRows) {
        const [d] = await server.deps.db
          .select()
          .from(notificationDeliveries)
          .where(eq(notificationDeliveries.notificationId, bad.id));
        expect([d?.status, d?.note]).toEqual(["skipped", "desk_access"]);
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "prevents stale-sector routing, cross-sector decisionId leaks, and stale source key retention",
    async () => {
      const t = await setupDeskTeam({ withLead: true });
      const sectorBId = await seedDeskSector(server, t.workspaceId, { name: "Sector B" });
      const leadB = await memberOf(server, t.workspaceId, "Lead B", `leadb${seq}@desk-notify.test`);
      await server.deps.db
        .insert(sectorMembers)
        .values({ workspaceId: t.workspaceId, sectorId: sectorBId, userId: leadB.user.id, role: "lead" });

      const rebound = await call(t.owner, "PATCH", `${t.w}/desk/bridges/${t.bridgeId}`, {
        sectorId: sectorBId,
      });
      expect(rebound.status).toBe(200);
      const staleRouted = await notifyDeskHandoff(server.deps, {
        workspaceId: t.workspaceId,
        conversationId: t.conversationId,
        bridgeId: t.bridgeId,
        sectorId: t.sectorId,
        decisionId: "dec_old",
        eventId: "dev_stale_sector",
        reason: "customer_request",
        summary: "Stale sector A event",
      });
      expect(staleRouted).toEqual([]);
      const leadBNotifications = await listNotifications(server.deps.db, {
        workspaceId: t.workspaceId,
        userId: leadB.user.id,
        filter: "all",
        limit: 20,
        now: clock,
      });
      expect(leadBNotifications.items).toHaveLength(0);

      const t2 = await setupDeskTeam({ withLead: true });
      await server.deps.db
        .update(externalConversations)
        .set({ assignedUserId: t2.outsider.user.id })
        .where(eq(externalConversations.id, t2.conversationId));
      const externalRecipients = await notifyDeskHandoff(server.deps, {
        workspaceId: t2.workspaceId,
        conversationId: t2.conversationId,
        bridgeId: t2.bridgeId,
        sectorId: t2.sectorId,
        decisionId: "dec_secret",
        eventId: "dev_ext_1",
        reason: "customer_request",
        summary: "Assigned outside sector",
      });
      expect(externalRecipients).toEqual([t2.outsider.user.id]);
      const [outsiderRow] = await server.deps.db
        .select()
        .from(notifications)
        .where(
          and(eq(notifications.workspaceId, t2.workspaceId), eq(notifications.userId, t2.outsider.user.id)),
        );
      expect(outsiderRow?.source.sectorId).toBe(t2.sectorId);
      expect("decisionId" in (outsiderRow?.source ?? {})).toBe(false);

      const t3 = await setupDeskTeam({ withLead: true });
      await notifyDeskHandoff(server.deps, {
        workspaceId: t3.workspaceId,
        conversationId: t3.conversationId,
        bridgeId: t3.bridgeId,
        sectorId: t3.sectorId,
        decisionId: "dec_first",
        eventId: "dev_clear_1",
        reason: "customer_request",
        summary: "First handoff with decision",
      });
      const [withDecision] = await server.deps.db
        .select()
        .from(notifications)
        .where(and(eq(notifications.workspaceId, t3.workspaceId), eq(notifications.userId, t3.lead.user.id)));
      expect(withDecision?.source.decisionId).toBe("dec_first");

      await notifyDeskHandoff(server.deps, {
        workspaceId: t3.workspaceId,
        conversationId: t3.conversationId,
        bridgeId: t3.bridgeId,
        sectorId: t3.sectorId,
        decisionId: null,
        eventId: "dev_clear_2",
        reason: "out_of_scope",
        summary: "Follow-up without decision",
      });
      const [clearedDecision] = await server.deps.db
        .select()
        .from(notifications)
        .where(and(eq(notifications.workspaceId, t3.workspaceId), eq(notifications.userId, t3.lead.user.id)));
      expect("decisionId" in (clearedDecision?.source ?? {})).toBe(false);
    },
    SERVER_TEST_MS,
  );

  test(
    "automatic SLA reminders respect active snoozes, per-kind push disable, and fyi rules while manual reminders still wake",
    async () => {
      const tSnooze = await setupDeskTeam({ withLead: true });
      await notifyDeskHandoff(server.deps, {
        workspaceId: tSnooze.workspaceId,
        conversationId: tSnooze.conversationId,
        bridgeId: tSnooze.bridgeId,
        sectorId: tSnooze.sectorId,
        eventId: "dev_sla_snooze",
        reason: "customer_request",
        summary: "Snoozed handoff",
      });
      const [snoozeRow] = await server.deps.db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.workspaceId, tSnooze.workspaceId),
            eq(notifications.userId, tSnooze.lead.user.id),
          ),
        );
      if (!snoozeRow) throw new Error("expected snoozed notification");
      expect(snoozeRow.source.autoReminder).toBe(true);
      const snoozeUntil = new Date(clock.getTime() + 60 * 60_000);
      await server.deps.db
        .update(notifications)
        .set({ mutedUntil: snoozeUntil, readAt: clock })
        .where(eq(notifications.id, snoozeRow.id));
      clock = new Date(clock.getTime() + DESK_HANDOFF_SLA_MS + 1_000);
      await notificationTick(server.deps);
      const [stillSnoozed] = await server.deps.db
        .select()
        .from(notifications)
        .where(eq(notifications.id, snoozeRow.id));
      expect(stillSnoozed?.mutedUntil?.toISOString()).toBe(snoozeUntil.toISOString());
      expect(stillSnoozed?.remindAt).not.toBeNull();
      expect(stillSnoozed?.source.autoReminder).toBe(true);

      const manualSnoozeAt = new Date(clock.getTime() + 5 * 60_000);
      const manualSnoozeRes = await call(
        tSnooze.lead,
        "POST",
        `${tSnooze.w}/notifications/${snoozeRow.id}/remind`,
        { at: manualSnoozeAt.toISOString() },
      );
      expect(manualSnoozeRes.status).toBe(200);
      const [snoozeAfterManual] = await server.deps.db
        .select()
        .from(notifications)
        .where(eq(notifications.id, snoozeRow.id));
      expect("autoReminder" in (snoozeAfterManual?.source ?? {})).toBe(false);

      const tPushOff = await setupDeskTeam({ withLead: true });
      await server.deps.db.insert(notificationSettings).values({
        workspaceId: tPushOff.workspaceId,
        userId: tPushOff.lead.user.id,
        settings: {
          ...DEFAULT_SETTINGS,
          push: true,
          email: false,
          kinds: { desk_handoff: { push: false } },
        },
      });
      await notifyDeskHandoff(server.deps, {
        workspaceId: tPushOff.workspaceId,
        conversationId: tPushOff.conversationId,
        bridgeId: tPushOff.bridgeId,
        sectorId: tPushOff.sectorId,
        eventId: "dev_sla_push_off",
        reason: "customer_request",
        summary: "Push disabled handoff",
      });
      const [pushOffRow] = await server.deps.db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.workspaceId, tPushOff.workspaceId),
            eq(notifications.userId, tPushOff.lead.user.id),
          ),
        );
      if (!pushOffRow) throw new Error("expected pushOff notification");
      clock = new Date(clock.getTime() + DESK_HANDOFF_SLA_MS + 1_000);
      await notificationTick(server.deps);
      expect(
        await server.deps.db
          .select()
          .from(notificationDeliveries)
          .where(
            and(
              eq(notificationDeliveries.notificationId, pushOffRow.id),
              eq(notificationDeliveries.channel, "push"),
            ),
          ),
      ).toHaveLength(0);

      const tFyi = await setupDeskTeam({ withLead: true });
      await server.deps.db.insert(notificationSettings).values({
        workspaceId: tFyi.workspaceId,
        userId: tFyi.lead.user.id,
        settings: {
          ...DEFAULT_SETTINGS,
          push: true,
          email: false,
          rules: [{ id: "r_fyi", kind: "desk_handoff", tab: "fyi" }],
        },
      });
      await notifyDeskHandoff(server.deps, {
        workspaceId: tFyi.workspaceId,
        conversationId: tFyi.conversationId,
        bridgeId: tFyi.bridgeId,
        sectorId: tFyi.sectorId,
        eventId: "dev_sla_fyi",
        reason: "customer_request",
        summary: "FYI routed handoff",
      });
      const [fyiRow] = await server.deps.db
        .select()
        .from(notifications)
        .where(
          and(eq(notifications.workspaceId, tFyi.workspaceId), eq(notifications.userId, tFyi.lead.user.id)),
        );
      if (!fyiRow) throw new Error("expected fyi notification");
      expect(fyiRow.tab).toBe("fyi");
      clock = new Date(clock.getTime() + DESK_HANDOFF_SLA_MS + 1_000);
      await notificationTick(server.deps);
      expect(
        await server.deps.db
          .select()
          .from(notificationDeliveries)
          .where(
            and(
              eq(notificationDeliveries.notificationId, fyiRow.id),
              eq(notificationDeliveries.channel, "push"),
            ),
          ),
      ).toHaveLength(0);

      const manualAt = new Date(clock.getTime() + 5 * 60_000);
      const manualRes = await call(
        tPushOff.lead,
        "POST",
        `${tPushOff.w}/notifications/${pushOffRow.id}/remind`,
        {
          at: manualAt.toISOString(),
        },
      );
      expect(manualRes.status).toBe(200);
      const [afterManualSet] = await server.deps.db
        .select()
        .from(notifications)
        .where(eq(notifications.id, pushOffRow.id));
      expect("autoReminder" in (afterManualSet?.source ?? {})).toBe(false);
      clock = new Date(manualAt.getTime() + 1_000);
      await notificationTick(server.deps);
      const manualDeliveries = await server.deps.db
        .select()
        .from(notificationDeliveries)
        .where(
          and(
            eq(notificationDeliveries.notificationId, pushOffRow.id),
            eq(notificationDeliveries.channel, "push"),
            eq(notificationDeliveries.cause, "reminder"),
          ),
        );
      expect(manualDeliveries).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "truncates excerpts without lone surrogates and omits latest.title on handoff notifications",
    async () => {
      const t = await setupDeskTeam({ withLead: true });
      const exact180 = `${"a".repeat(178)}😀?`;
      const over180 = `${"a".repeat(178)}😀?!`;
      const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

      await notifyDeskHandoff(server.deps, {
        workspaceId: t.workspaceId,
        conversationId: t.conversationId,
        bridgeId: t.bridgeId,
        sectorId: t.sectorId,
        eventId: "dev_unicode_h",
        reason: "customer_request",
        summary: exact180,
      });
      await notifyDeskGap(server.deps, {
        workspaceId: t.workspaceId,
        conversationId: t.conversationId,
        bridgeId: t.bridgeId,
        sectorId: t.sectorId,
        eventId: "dev_unicode_g",
        question: exact180,
        summary: over180,
      });

      const [handoff] = await server.deps.db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.workspaceId, t.workspaceId),
            eq(notifications.userId, t.lead.user.id),
            eq(notifications.groupKey, `desk_handoff:${t.conversationId}`),
          ),
        );
      const [gap] = await server.deps.db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.workspaceId, t.workspaceId),
            eq(notifications.userId, t.lead.user.id),
            eq(notifications.groupKey, `desk_gap:${t.conversationId}`),
          ),
        );
      expect(handoff?.latest.title).toBeUndefined();
      expect(loneSurrogate.test(String(handoff?.latest.text ?? ""))).toBe(false);
      expect(handoff?.latest.text).toBe(exact180);
      expect(loneSurrogate.test(String(gap?.latest.title ?? ""))).toBe(false);
      expect(loneSurrogate.test(String(gap?.latest.text ?? ""))).toBe(false);
      expect(gap?.latest.title).toBe(exact180);
      expect(gap?.latest.text).toBe(`${"a".repeat(178)}😀…`);
    },
    SERVER_TEST_MS,
  );

  test(
    "redacts decisionId on list, route mutations, and realtime events after sector membership is removed while assignment persists",
    async () => {
      const t = await setupDeskTeam({ assigned: "member" });
      if (!t.sectorId) throw new Error("expected sectorId");
      const decisionId = newId("dec");
      await server.deps.db.insert(schema.decisionItems).values({
        id: decisionId,
        workspaceId: t.workspaceId,
        sectorId: t.sectorId,
        kind: "desk_handoff",
        status: "pending",
        title: "Handoff",
        summary: "Needs person",
        subjectKind: "desk_conversation",
        subjectId: t.conversationId,
        payload: { conversationId: t.conversationId, bridgeId: t.bridgeId, sectorId: t.sectorId },
      });

      await notifyDeskHandoff(server.deps, {
        workspaceId: t.workspaceId,
        conversationId: t.conversationId,
        bridgeId: t.bridgeId,
        sectorId: t.sectorId,
        decisionId,
        eventId: "dev_dec_live_acl",
        reason: "customer_request",
        summary: "Needs person",
      });

      const beforeRevoke = await listNotifications(server.deps.db, {
        workspaceId: t.workspaceId,
        userId: t.member.user.id,
        filter: "all",
        limit: 10,
        now: clock,
      });
      expect(beforeRevoke.items[0]?.source.decisionId).toBe(decisionId);
      const noticeId = beforeRevoke.items[0]?.id;
      if (!noticeId) throw new Error("expected noticeId");

      await server.deps.db
        .delete(sectorMembers)
        .where(
          and(
            eq(sectorMembers.workspaceId, t.workspaceId),
            eq(sectorMembers.sectorId, t.sectorId),
            eq(sectorMembers.userId, t.member.user.id),
          ),
        );

      const afterRevoke = await listNotifications(server.deps.db, {
        workspaceId: t.workspaceId,
        userId: t.member.user.id,
        filter: "all",
        limit: 10,
        now: clock,
      });
      expect(afterRevoke.items).toHaveLength(1);
      expect(afterRevoke.items[0]?.source.conversationId).toBe(t.conversationId);
      expect(afterRevoke.items[0]?.source.decisionId).toBeUndefined();

      const realtimeEvents: Record<string, unknown>[] = [];
      const origToUser = server.deps.hub.toUser.bind(server.deps.hub);
      server.deps.hub.toUser = (wsId, uid, event) => {
        if (wsId === t.workspaceId && uid === t.member.user.id && event.type === "notification.shown") {
          realtimeEvents.push(event as Record<string, unknown>);
        }
        return origToUser(wsId, uid, event);
      };
      try {
        const readRes = await call(t.member, "POST", `${t.w}/notifications/${noticeId}/read`, { read: true });
        expect(readRes.status).toBe(200);
        expect(readRes.body.source.conversationId).toBe(t.conversationId);
        expect(readRes.body.source.decisionId).toBeUndefined();
        const shown = realtimeEvents[0]?.notification as { source?: Record<string, unknown> } | undefined;
        expect(shown?.source?.conversationId).toBe(t.conversationId);
        expect(shown?.source?.decisionId).toBeUndefined();
      } finally {
        server.deps.hub.toUser = origToUser;
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "subsequent Desk event with earlier or equal automatic SLA preserves a pending manual reminder",
    async () => {
      const t = await setupDeskTeam({ withLead: true });
      await server.deps.db.insert(notificationSettings).values({
        workspaceId: t.workspaceId,
        userId: t.lead.user.id,
        settings: {
          ...DEFAULT_SETTINGS,
          push: true,
          email: false,
          kinds: { desk_handoff: { push: false } },
        },
      });
      await notifyDeskHandoff(server.deps, {
        workspaceId: t.workspaceId,
        conversationId: t.conversationId,
        bridgeId: t.bridgeId,
        sectorId: t.sectorId,
        eventId: "dev_manual_keep_1",
        reason: "customer_request",
        summary: "First handoff",
      });
      const [initial] = await server.deps.db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.workspaceId, t.workspaceId),
            eq(notifications.userId, t.lead.user.id),
            eq(notifications.groupKey, `desk_handoff:${t.conversationId}`),
          ),
        );
      if (!initial) throw new Error("expected initial notification");

      const manualAt = new Date(clock.getTime() + 60 * 60_000);
      const setManual = await call(t.lead, "POST", `${t.w}/notifications/${initial.id}/remind`, {
        at: manualAt.toISOString(),
      });
      expect(setManual.status).toBe(200);

      await notifyDeskHandoff(server.deps, {
        workspaceId: t.workspaceId,
        conversationId: t.conversationId,
        bridgeId: t.bridgeId,
        sectorId: t.sectorId,
        eventId: "dev_manual_keep_2_earlier",
        reason: "customer_request",
        summary: "Second handoff with earlier 15m auto SLA",
      });
      const [afterEarlier] = await server.deps.db
        .select()
        .from(notifications)
        .where(eq(notifications.id, initial.id));
      expect(afterEarlier?.remindAt?.toISOString()).toBe(manualAt.toISOString());
      expect("autoReminder" in (afterEarlier?.source ?? {})).toBe(false);

      clock = new Date(manualAt.getTime() - DESK_HANDOFF_SLA_MS);
      await notifyDeskHandoff(server.deps, {
        workspaceId: t.workspaceId,
        conversationId: t.conversationId,
        bridgeId: t.bridgeId,
        sectorId: t.sectorId,
        eventId: "dev_manual_keep_3_equal",
        reason: "customer_request",
        summary: "Third handoff with equal auto SLA",
      });
      const [afterEqual] = await server.deps.db
        .select()
        .from(notifications)
        .where(eq(notifications.id, initial.id));
      expect(afterEqual?.remindAt?.toISOString()).toBe(manualAt.toISOString());
      expect("autoReminder" in (afterEqual?.source ?? {})).toBe(false);

      clock = new Date(manualAt.getTime() + 1_000);
      await notificationTick(server.deps);
      const reminderDeliveries = await server.deps.db
        .select()
        .from(notificationDeliveries)
        .where(
          and(
            eq(notificationDeliveries.notificationId, initial.id),
            eq(notificationDeliveries.channel, "push"),
            eq(notificationDeliveries.cause, "reminder"),
          ),
        );
      expect(reminderDeliveries).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );
});
