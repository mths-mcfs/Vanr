import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type * as T from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { and, eq, sql } from "drizzle-orm";
import { type ScriptedDesk, scriptedDesk, seedDeskSector } from "../../test/desk-kit";
import { SERVER_TEST_MS, settle, signedIn, startTestServer } from "../../test/harness";
import { call, ws } from "../../test/route-calls";
import { memberOf, seedWorkspace } from "../../test/seed";
import { configureDeskLimitsForTest } from "../integrations/desk-bridges";
import { bindDeskRuntime, resetDeskRuntimeForTest } from "../integrations/desk-compiler";
import type { RunningServer } from "../server";
import {
  canApplyPauseReason,
  configureDeskEscalationForTest,
  effectivePauseReason,
  sweepDeskPauseLifecycle,
} from "./escalation";
import { processDueDeskTurns } from "./turn-worker";

let server: RunningServer;
let model: ScriptedDesk;

const okFetch: typeof fetch = Object.assign(async () => Response.json({ ok: true, messageid: "uaz-out-1" }), {
  preconnect: () => {},
});

const postHook = (url: string, body: unknown) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const uazInbound = (id: string, phone: string, text: string) => ({
  message: {
    messageid: id,
    chatid: `${phone}@s.whatsapp.net`,
    sender: phone,
    senderName: "Cliente",
    text,
  },
});

const uazFromMe = (id: string, phone: string, text: string) => ({
  message: {
    messageid: id,
    chatid: `${phone}@s.whatsapp.net`,
    sender: "5511000000000",
    fromMe: true,
    wasSentByApi: false,
    text,
  },
});

let seq = 0;
async function setupDesk(deskConfig?: T.DeskConfigInput) {
  const n = ++seq;
  const admin = await signedIn(server, "Ana", `esc-ana${n}@desk.test`);
  const { workspaceId } = await seedWorkspace(server, admin);
  const member = await memberOf(server, workspaceId, "Beto", `esc-beto${n}@desk.test`);
  const w = ws(workspaceId);
  const sectorId = await seedDeskSector(server, workspaceId);
  await server.deps.db
    .insert(schema.sectorMembers)
    .values({ workspaceId, sectorId, userId: member.user.id, role: "lead" });
  const created = await call(admin, "POST", `${w}/desk/bridges`, {
    platform: "whatsapp",
    provider: "uazapi",
    label: `Esc ${n}`,
    baseUrl: "https://uaz.example",
    apiToken: `tok-esc-${n}-secret-1234`,
    autoReplyEnabled: true,
    audienceMode: "open",
    sectorId,
    deskConfig: { debounceMs: 0, ...deskConfig },
  });
  expect(created.status).toBe(201);
  const bridgeId = created.body.bridge.id as string;
  const hook = created.body.tokenizedWebhookUrl as string;
  const convRow = async (cid: string) =>
    (
      await server.deps.db
        .select()
        .from(schema.externalConversations)
        .where(eq(schema.externalConversations.id, cid))
    )[0];
  const msgsOf = async (cid: string) =>
    server.deps.db
      .select()
      .from(schema.externalMessages)
      .where(eq(schema.externalMessages.conversationId, cid));
  const turnsOf = async (cid: string) =>
    server.deps.db.select().from(schema.deskTurns).where(eq(schema.deskTurns.conversationId, cid));
  const notificationsOf = async (cid: string) =>
    server.deps.db
      .select()
      .from(schema.notifications)
      .where(
        and(
          eq(schema.notifications.workspaceId, workspaceId),
          sql`${schema.notifications.source}->>'conversationId' = ${cid}`,
        ),
      );
  return {
    workspaceId,
    admin,
    member,
    w,
    sectorId,
    bridgeId,
    hook,
    convRow,
    msgsOf,
    turnsOf,
    notificationsOf,
  };
}

beforeAll(async () => {
  server = await startTestServer({
    fetchExternal: okFetch,
    env: { ALLOW_PRIVATE_NETWORKS: "true", ALLOW_PLAINTEXT_INTEGRATIONS: "true" },
  });
  model = scriptedDesk({ test: true });
  bindDeskRuntime(server.deps, { model: model.port });
}, SERVER_TEST_MS);

beforeEach(() => {
  configureDeskLimitsForTest();
  configureDeskEscalationForTest();
  model.requests.length = 0;
});

afterAll(async () => {
  configureDeskLimitsForTest();
  configureDeskEscalationForTest();
  resetDeskRuntimeForTest(server.deps);
  await server?.stop();
}, SERVER_TEST_MS);

describe("Emenda E2: pause provenance hierarchy", () => {
  test("enforces strict restrictive ordering operator > takeover > handoff > human_reply", () => {
    const reasons: readonly (T.DeskPauseReason | null)[] = [
      null,
      "human_reply",
      "handoff",
      "takeover",
      "operator",
    ];
    for (const current of reasons) {
      for (const incoming of ["human_reply", "handoff", "takeover", "operator"] as const) {
        const currentIdx = reasons.indexOf(current);
        const incomingIdx = reasons.indexOf(incoming);
        expect(canApplyPauseReason(current, incoming)).toBe(incomingIdx >= currentIdx);
      }
    }
    expect(effectivePauseReason({ autoReplyOverride: "off", pauseReason: null })).toBe("operator");
    expect(effectivePauseReason({ autoReplyOverride: "inherit", pauseReason: null })).toBeNull();
  });

  test(
    "human_reply from UI or phone NEVER downgrades handoff, takeover or operator pauses",
    async () => {
      const t = await setupDesk({ humanReplyPauseTtlMinutes: 30 });
      const phone = "5511977770001";

      const inRes = await postHook(
        t.hook,
        uazInbound("esc-h1", phone, "[[handoff:sensitive:Precisa humano]]"),
      );
      const { conversationId: cid } = (await inRes.json()) as { conversationId: string };
      await settle(server);

      const afterHandoff = await t.convRow(cid);
      expect(afterHandoff?.autoReplyOverride).toBe("off");
      expect(afterHandoff?.pauseReason).toBe("handoff");
      expect(afterHandoff?.pauseExpiresAt).toBeNull();
      expect(afterHandoff?.pauseSlaAt).not.toBeNull();

      const phoneReply = await postHook(
        t.hook,
        uazFromMe("esc-fm-1", phone, "Oi, já estou vendo pelo celular"),
      );
      expect(phoneReply.status).toBe(200);
      await settle(server);

      const afterPhone = await t.convRow(cid);
      expect(afterPhone?.pauseReason).toBe("handoff");
      expect(afterPhone?.pauseExpiresAt).toBeNull();
      expect(afterPhone?.autoReplyOverride).toBe("off");

      const uiReply = await call(t.member, "POST", `${t.w}/desk/conversations/${cid}/messages`, {
        direction: "outbound",
        body: "Resposta pela UI durante handoff",
      });
      expect(uiReply.status).toBe(201);
      await settle(server);

      const afterUi = await t.convRow(cid);
      expect(afterUi?.pauseReason).toBe("handoff");
      expect(afterUi?.pauseExpiresAt).toBeNull();

      const takeoverRes = await call(t.member, "PATCH", `${t.w}/desk/conversations/${cid}`, {
        autoReplyOverride: "off",
        assignedUserId: t.member.user.id,
      });
      expect(takeoverRes.status).toBe(200);
      expect(takeoverRes.body.conversation.pauseReason).toBe("takeover");
      expect(takeoverRes.body.conversation.pauseExpiresAt).toBeNull();

      const operatorRes = await call(t.member, "PATCH", `${t.w}/desk/conversations/${cid}`, {
        autoReplyOverride: "off",
        pauseReason: "operator",
      });
      expect(operatorRes.status).toBe(200);
      expect(operatorRes.body.conversation.pauseReason).toBe("operator");
      expect(operatorRes.body.conversation.pauseExpiresAt).toBeNull();
      expect(operatorRes.body.conversation.pauseSlaAt).toBeNull();

      const downgradedAttempt = await call(t.member, "PATCH", `${t.w}/desk/conversations/${cid}`, {
        autoReplyOverride: "off",
        assignedUserId: t.member.user.id,
      });
      expect(downgradedAttempt.status).toBe(200);
      expect(downgradedAttempt.body.conversation.pauseReason).toBe("operator");
      expect(downgradedAttempt.body.conversation.pauseExpiresAt).toBeNull();
    },
    SERVER_TEST_MS,
  );

  test(
    "operator pause never expires automatically; takeover and handoff escalate SLA idempotently without auto-resuming",
    async () => {
      const t = await setupDesk({ humanReplyPauseTtlMinutes: 5, pauseSlaMinutes: 10 });
      const phoneOp = "5511977770010";
      const phoneTk = "5511977770011";

      const rOp = await postHook(t.hook, uazInbound("op-1", phoneOp, "[[reply:Ola op]]"));
      const { conversationId: cidOp } = (await rOp.json()) as { conversationId: string };
      await settle(server);
      await call(t.member, "PATCH", `${t.w}/desk/conversations/${cidOp}`, { autoReplyOverride: "off" });
      expect((await t.convRow(cidOp))?.pauseReason).toBe("operator");

      await sweepDeskPauseLifecycle(server.deps);
      await postHook(t.hook, uazInbound("op-2", phoneOp, "[[reply:Nao deve responder]]"));
      await settle(server);
      expect((await t.convRow(cidOp))?.pauseReason).toBe("operator");
      expect((await t.msgsOf(cidOp)).filter((m) => m.direction === "outbound")).toHaveLength(1);

      const rTk = await postHook(t.hook, uazInbound("tk-1", phoneTk, "[[reply:Ola tk]]"));
      const { conversationId: cidTk } = (await rTk.json()) as { conversationId: string };
      await settle(server);
      await call(t.member, "PATCH", `${t.w}/desk/conversations/${cidTk}`, {
        autoReplyOverride: "off",
        assignedUserId: t.member.user.id,
        status: "pending",
      });
      expect((await t.convRow(cidTk))?.pauseReason).toBe("takeover");
      await server.deps.db
        .update(schema.externalConversations)
        .set({ pauseSlaAt: sql`clock_timestamp() - interval '2 minutes'` })
        .where(eq(schema.externalConversations.id, cidTk));

      const firstSweep = await sweepDeskPauseLifecycle(server.deps);
      expect(firstSweep.slaEscalated).toBeGreaterThanOrEqual(1);
      const afterFirst = await t.convRow(cidTk);
      expect(afterFirst?.autoReplyOverride).toBe("off");
      expect(afterFirst?.pauseReason).toBe("takeover");
      expect(afterFirst?.pauseSlaNotifiedAt).not.toBeNull();
      const notifs1 = await t.notificationsOf(cidTk);
      expect(notifs1.length).toBe(1);

      const secondSweep = await sweepDeskPauseLifecycle(server.deps);
      expect(secondSweep.slaEscalated).toBe(0);
      expect((await t.notificationsOf(cidTk)).length).toBe(1);

      await postHook(t.hook, uazInbound("tk-2", phoneTk, "[[reply:Ainda esperando]]"));
      await settle(server);
      expect((await t.convRow(cidTk))?.autoReplyOverride).toBe("off");
      expect((await t.msgsOf(cidTk)).filter((m) => m.direction === "outbound")).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "human_reply opt-in TTL renews on repeated replies, never wakes up zombie replies, alerts on unanswered pendency, and lazily resumes only on next inbound",
    async () => {
      const t = await setupDesk({ humanReplyPauseTtlMinutes: 15 });
      const phone = "5511977770020";

      const r1 = await postHook(t.hook, uazInbound("hr-1", phone, "[[reply:Primeira resposta IA]]"));
      const { conversationId: cid } = (await r1.json()) as { conversationId: string };
      await settle(server);

      const ui1 = await call(t.member, "POST", `${t.w}/desk/conversations/${cid}/messages`, {
        direction: "outbound",
        body: "Humano assumiu",
      });
      expect(ui1.status).toBe(201);
      await settle(server);
      const afterUi1 = await t.convRow(cid);
      expect(afterUi1?.autoReplyOverride).toBe("off");
      expect(afterUi1?.pauseReason).toBe("human_reply");
      expect(afterUi1?.pauseExpiresAt).not.toBeNull();
      const firstExpiry = afterUi1?.pauseExpiresAt?.getTime() ?? 0;

      await Bun.sleep(25);
      const ui2 = await call(t.member, "POST", `${t.w}/desk/conversations/${cid}/messages`, {
        direction: "outbound",
        body: "Segunda resposta humana renova TTL",
      });
      expect(ui2.status).toBe(201);
      await settle(server);
      const afterUi2 = await t.convRow(cid);
      expect(afterUi2?.pauseExpiresAt?.getTime() ?? 0).toBeGreaterThan(firstExpiry);

      await postHook(t.hook, uazInbound("hr-old", phone, "[[reply:ZUMBI PROIBIDO]]"));
      await settle(server);
      expect((await t.msgsOf(cid)).filter((m) => m.body === "ZUMBI PROIBIDO")).toHaveLength(0);
      const turnsBeforeExpiry = await t.turnsOf(cid);

      await server.deps.db
        .update(schema.externalConversations)
        .set({ pauseExpiresAt: sql`clock_timestamp() - interval '1 minute'` })
        .where(eq(schema.externalConversations.id, cid));

      const sweep1 = await sweepDeskPauseLifecycle(server.deps);
      expect(sweep1.ttlPendingNotified).toBeGreaterThanOrEqual(1);
      expect(await processDueDeskTurns(server.deps, { conversationId: cid })).toBe(0);
      await settle(server);

      expect((await t.turnsOf(cid)).length).toBe(turnsBeforeExpiry.length);
      expect((await t.msgsOf(cid)).filter((m) => m.body === "ZUMBI PROIBIDO")).toHaveLength(0);
      expect((await t.notificationsOf(cid)).length).toBe(1);

      const sweep2 = await sweepDeskPauseLifecycle(server.deps);
      expect(sweep2.ttlPendingNotified).toBe(0);
      expect((await t.notificationsOf(cid)).length).toBe(1);

      const rNext = await postHook(t.hook, uazInbound("hr-new", phone, "[[reply:Retomada preguicosa ok]]"));
      expect(rNext.status).toBe(202);
      await settle(server);

      const afterResume = await t.convRow(cid);
      expect(afterResume?.autoReplyOverride).toBe("inherit");
      expect(afterResume?.pauseReason).toBeNull();
      expect(afterResume?.pauseExpiresAt).toBeNull();
      const agentBodies = (await t.msgsOf(cid))
        .filter((m) => m.direction === "outbound" && m.senderType === "agent")
        .map((m) => m.body);
      expect(agentBodies).toEqual(["Primeira resposta IA", "Retomada preguicosa ok"]);
    },
    SERVER_TEST_MS,
  );
});
