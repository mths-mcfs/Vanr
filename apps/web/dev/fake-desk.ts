// Desk bridges, conversations and messages for the fake server.
import type * as T from "@vanr/contract";
import {
  can,
  DESK_AUTO_REPLY_OVERRIDES,
  DESK_CONVERSATION_STATUSES,
  DESK_PLATFORMS,
  DESK_PROVIDERS,
} from "@vanr/contract";
import type { FilesHost, FilesReply } from "./fake-files.ts";

type Scope = { workspaceId: string; user: T.User; role: T.Role };
type Host = FilesHost & { agents: (workspaceId: string) => T.Agent[] };
export type StoredBridge = T.DeskBridge & { workspaceId: string };
export type StoredConversation = T.DeskConversation & { workspaceId: string };
export type StoredMessage = T.DeskMessage & { workspaceId: string };

const ok = (status: number, body: unknown): FilesReply => ({ status, body });
const fail = (status: number, code: string, message: string) => ok(status, { error: { code, message } });
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const optStr = (v: unknown) => (v === null ? null : typeof v === "string" ? v : undefined);
const WS = "workspace_birchwood";

export class FakeDesk {
  bridges: StoredBridge[] = [];
  conversations: StoredConversation[] = [];
  messages: StoredMessage[] = [];
  pageLimit = 50;

  constructor(private readonly host: Host) {}

  clear(): void {
    this.bridges = [];
    this.conversations = [];
    this.messages = [];
    this.pageLimit = 50;
  }

  seed(): void {
    this.clear();
    const ago = (m: number) => new Date(this.host.now().getTime() - m * 60_000).toISOString();
    const addB = (
      id: string,
      platform: T.DeskPlatform,
      provider: T.DeskProvider,
      label: string,
      extra?: Partial<StoredBridge>,
    ) => {
      const em = provider === "email_imap";
      const meta = !em && provider !== "uazapi" && provider !== "zapi";
      this.bridges.push({
        id,
        workspaceId: WS,
        platform,
        provider,
        label,
        mailConnectionId: null,
        baseUrl: null,
        accountRef: null,
        agentId: null,
        allowlist: [],
        autoReplyEnabled: false,
        enabled: true,
        destinationEpoch: 1,
        version: 1,
        webhookUrl: em ? "" : `https://vanr.test/api/v1/desk/webhooks/${id}`,
        webhookSecretConfigured: !em,
        verifyTokenConfigured: meta,
        apiTokenConfigured: !em,
        createdAt: ago(1440),
        updatedAt: ago(120),
        ...extra,
      });
    };
    addB("brg_wa_uazapi", "whatsapp", "uazapi", "WhatsApp Comercial", {
      baseUrl: "https://birchwood.uazapi.example",
      agentId: "agt_scout",
    });
    addB("brg_wa_cloud", "whatsapp", "whatsapp_cloud", "WhatsApp Suporte Oficial", {
      accountRef: "104920384712",
      agentId: "agt_ledger",
      autoReplyEnabled: true,
    });
    addB("brg_ig_meta", "instagram", "instagram_meta", "Instagram @birchwoodprint", {
      accountRef: "17841400991234",
      agentId: "agt_scout",
    });
    addB("brg_fb_meta", "facebook", "messenger_meta", "Facebook Birchwood Labs", {
      accountRef: "9928374651",
      enabled: false,
    });
    addB("brg_email_imap", "email", "email_imap", "Atendimento por e-mail", {
      mailConnectionId: "mail_support",
      agentId: "agt_tally",
    });

    const addC = (
      id: string,
      bridgeId: string,
      platform: T.DeskPlatform,
      contactName: string,
      contactHandle: string,
      mins: number,
      extra?: Partial<StoredConversation>,
    ) => {
      this.conversations.push({
        id,
        workspaceId: WS,
        bridgeId,
        platform,
        destinationEpoch: 1,
        externalKey: contactHandle,
        contactName,
        contactHandle,
        contactAvatarUrl: null,
        subject: null,
        status: "open",
        assignedUserId: null,
        assignedAgentId: null,
        autoReplyOverride: "inherit",
        unreadCount: 0,
        lastMessageAt: ago(mins),
        lastMessagePreview: null,
        createdAt: ago(mins + 120),
        updatedAt: ago(mins),
        ...extra,
      });
    };
    addC("conv_wa_1", "brg_wa_uazapi", "whatsapp", "Camila Ferreira", "+55 11 98412-3310", 8, {
      assignedUserId: "usr_ana",
      assignedAgentId: "agt_scout",
      unreadCount: 2,
      lastMessagePreview: "Perfeito, muito obrigada! Podem mandar o boleto atualizado também?",
    });
    addC("conv_ig_1", "brg_ig_meta", "instagram", "Studio Maré", "@studiomare.design", 22, {
      assignedUserId: "usr_jonas",
      assignedAgentId: "agt_scout",
      autoReplyOverride: "off",
      unreadCount: 1,
      lastMessagePreview: "Vocês fazem verniz localizado em tiragem curta?",
    });
    addC("conv_fb_1", "brg_fb_meta", "facebook", "Marina Costa", "marina.costa.print", 55, {
      lastMessagePreview: "Qual o horário de retirada na gráfica hoje?",
    });
    addC("conv_email_1", "brg_email_imap", "email", "Rafael Nogueira", "rafael@graficanorte.example", 95, {
      subject: "Orçamento papel couché 170g - tiragem mensal",
      status: "pending",
      assignedUserId: "usr_ana",
      assignedAgentId: "agt_tally",
      lastMessagePreview: "Precisamos de proposta para 2.000 exemplares.",
    });
    addC("conv_wa_2", "brg_wa_cloud", "whatsapp", "Lucas Andrade", "+55 21 97704-1988", 420, {
      status: "resolved",
      assignedUserId: "usr_iris",
      assignedAgentId: "agt_ledger",
      autoReplyOverride: "on",
      lastMessagePreview: "Nota fiscal recebida, tudo certo por aqui!",
    });

    const bMap = new Map(this.conversations.map((c) => [c.id, c.bridgeId]));
    const addM = (
      id: string,
      conversationId: string,
      direction: T.DeskMessageDirection,
      senderName: string,
      body: string,
      mins: number,
      extra?: Partial<StoredMessage>,
    ) => {
      this.messages.push({
        id,
        workspaceId: WS,
        conversationId,
        bridgeId: bMap.get(conversationId) ?? "brg_wa_uazapi",
        destinationEpoch: 1,
        direction,
        senderType: direction === "inbound" ? "contact" : senderName === "Scout" ? "agent" : "person",
        senderId: null,
        senderName,
        body,
        attachments: [],
        externalMessageId: direction === "internal_note" ? null : `ext_${id}`,
        untrustedMeta: null,
        deliveryStatus:
          direction === "inbound" ? "received" : direction === "internal_note" ? "internal" : "sent",
        deliveryAttempts: direction === "outbound" ? 1 : 0,
        deliveryError: null,
        runId: null,
        createdAt: ago(mins),
        updatedAt: ago(mins),
        ...extra,
      });
    };
    const [W, I, F, E, W2] = ["conv_wa_1", "conv_ig_1", "conv_fb_1", "conv_email_1", "conv_wa_2"];
    const [CAM, ANA, SCT] = ["Camila Ferreira", "Ana Beatriz Souza", "Scout"];
    addM(
      "msg_wa_1",
      W,
      "inbound",
      CAM,
      "Olá! Fizemos o pedido #4812 de 500 catálogos na semana passada.",
      180,
    );
    addM("msg_wa_2", W, "outbound", ANA, "Oi Camila! Já estou conferindo o status do lote #4812.", 170);
    addM("msg_wa_3", W, "inbound", CAM, "Vocês conseguem confirmar se a entrega chega ainda na sexta?", 45);
    addM(
      "msg_wa_4",
      W,
      "internal_note",
      SCT,
      "Conferi o cronograma da gráfica: acabamento termina amanhã às 16h.",
      35,
    );
    addM(
      "msg_wa_5",
      W,
      "outbound",
      ANA,
      "Confirmado, Camila. Coleta quinta de manhã e entrega sexta até 14h.",
      25,
    );
    addM("msg_wa_6", W, "outbound", ANA, "Enviei o rastreio preliminar.", 15, {
      deliveryStatus: "failed",
      deliveryError: "Gateway timeout",
    });
    addM(
      "msg_wa_7",
      W,
      "inbound",
      CAM,
      "Perfeito, muito obrigada! Podem mandar o boleto atualizado também?",
      8,
    );
    addM("msg_ig_1", I, "inbound", "Studio Maré", "Vocês fazem verniz localizado em tiragem curta?", 40);
    addM("msg_ig_2", I, "internal_note", "Jonas Lind", "Confirmar chapa UV com a produção.", 30);
    addM("msg_ig_3", I, "outbound", SCT, "Fazemos sim! Prazo médio de 4 dias úteis.", 22, {
      deliveryStatus: "ambiguous",
      deliveryError: "No receipt",
    });
    addM("msg_fb_1", F, "inbound", "Marina Costa", "Qual o horário de retirada na gráfica hoje?", 55);
    addM("msg_em_1", E, "inbound", "Rafael Nogueira", "Precisamos de proposta para 2.000 exemplares.", 95);
    addM("msg_wa2_1", W2, "inbound", "Lucas Andrade", "Nota fiscal recebida, tudo certo por aqui!", 420);
  }

  operations(): Record<string, (p: Record<string, unknown>, session: string | undefined) => FilesReply> {
    const within =
      (fn: (s: Scope, p: Record<string, unknown>) => FilesReply, cfg = false) =>
      (p: Record<string, unknown>, session: string | undefined) => {
        const s = this.host.scope(p, session);
        if ("status" in s) return s;
        return cfg && !can(s.role, "configure") ? fail(403, "forbidden", "Forbidden") : fn(s, p);
      };
    const strip = <R extends { workspaceId: string }>({ workspaceId: _, ...rest }: R) => rest;
    const byB = (s: Scope, id: unknown) =>
      this.bridges.find((b) => b.workspaceId === s.workspaceId && b.id === str(id));
    const byC = (s: Scope, id: unknown) =>
      this.conversations.find((c) => c.workspaceId === s.workspaceId && c.id === str(id));
    const patchB = (b: StoredBridge, p: Record<string, unknown>) => {
      if (typeof p.label === "string" && p.label.trim()) b.label = p.label.trim();
      if (p.agentId !== undefined) b.agentId = optStr(p.agentId) ?? null;
      if (p.baseUrl !== undefined) b.baseUrl = optStr(p.baseUrl) ?? null;
      if (p.accountRef !== undefined) b.accountRef = optStr(p.accountRef) ?? null;
      if (p.mailConnectionId !== undefined) b.mailConnectionId = optStr(p.mailConnectionId) ?? null;
      if (Array.isArray(p.allowlist))
        b.allowlist = p.allowlist.filter((x): x is string => typeof x === "string");
      if (typeof p.autoReplyEnabled === "boolean") b.autoReplyEnabled = p.autoReplyEnabled;
      if (typeof p.enabled === "boolean") b.enabled = p.enabled;
      if (typeof p.apiToken === "string" && p.apiToken) b.apiTokenConfigured = true;
    };
    const secrets = (b: StoredBridge, tag: string) => {
      const s = b.provider === "email_imap" ? "" : `whsec_${b.id}_${tag}`;
      const tokUrl = b.provider === "uazapi" || b.provider === "zapi" ? `${b.webhookUrl}?token=${s}` : null;
      return {
        bridge: strip(b),
        webhookSecret: s,
        verifyToken: b.verifyTokenConfigured ? `vtok_${b.id}_${tag}` : null,
        tokenizedWebhookUrl: tokUrl,
      };
    };

    return {
      listDeskBridges: within(
        (s) => ok(200, { bridges: this.bridges.filter((b) => b.workspaceId === s.workspaceId).map(strip) }),
        true,
      ),
      createDeskBridge: within((s, p) => {
        const [platform, provider, label] = [
          str(p.platform) as T.DeskPlatform | undefined,
          str(p.provider) as T.DeskProvider | undefined,
          str(p.label)?.trim(),
        ];
        if (
          !platform ||
          !DESK_PLATFORMS.includes(platform) ||
          !provider ||
          !DESK_PROVIDERS.includes(provider) ||
          !label
        )
          return fail(400, "invalid_request", "Invalid bridge");
        const id = this.host.id("brg");
        const now = this.host.now().toISOString();
        const em = provider === "email_imap";
        const b: StoredBridge = {
          id,
          workspaceId: s.workspaceId,
          platform,
          provider,
          label,
          mailConnectionId: null,
          baseUrl: null,
          accountRef: null,
          agentId: null,
          allowlist: [],
          autoReplyEnabled: false,
          enabled: true,
          destinationEpoch: 1,
          version: 1,
          webhookUrl: em ? "" : `https://vanr.test/api/v1/desk/webhooks/${id}`,
          webhookSecretConfigured: !em,
          verifyTokenConfigured: !em && provider !== "uazapi" && provider !== "zapi",
          apiTokenConfigured: false,
          createdAt: now,
          updatedAt: now,
        };
        patchB(b, p);
        this.bridges.push(b);
        this.host.emit(s.workspaceId, { type: "desk.bridge_updated", bridgeId: id });
        return ok(201, secrets(b, "once"));
      }, true),
      updateDeskBridge: within((s, p) => {
        const b = byB(s, p.bridgeId);
        if (!b) return fail(404, "not_found", "Bridge not found");
        patchB(b, p);
        b.version += 1;
        b.updatedAt = this.host.now().toISOString();
        this.host.emit(s.workspaceId, { type: "desk.bridge_updated", bridgeId: b.id });
        return ok(200, { bridge: strip(b) });
      }, true),
      deleteDeskBridge: within((s, p) => {
        const i = this.bridges.findIndex((b) => b.workspaceId === s.workspaceId && b.id === str(p.bridgeId));
        if (i === -1) return fail(404, "not_found", "Bridge not found");
        const [gone] = this.bridges.splice(i, 1);
        if (gone) this.host.emit(s.workspaceId, { type: "desk.bridge_updated", bridgeId: gone.id });
        return ok(204, null);
      }, true),
      testDeskBridge: within((s, p) => {
        const b = byB(s, p.bridgeId);
        return b
          ? ok(200, { ok: true, status: 200, message: `Connected to ${b.label} (HTTP 200)` })
          : fail(404, "not_found", "Bridge not found");
      }, true),
      rotateDeskBridgeSecret: within((s, p) => {
        const b = byB(s, p.bridgeId);
        if (!b) return fail(404, "not_found", "Bridge not found");
        b.version += 1;
        b.updatedAt = this.host.now().toISOString();
        this.host.emit(s.workspaceId, { type: "desk.bridge_updated", bridgeId: b.id });
        return ok(200, secrets(b, `v${b.version}`));
      }, true),
      listDeskConversations: within((s, p) => {
        const q = str(p.q)?.trim().toLowerCase();
        const conversations = this.conversations
          .filter(
            (c) =>
              c.workspaceId === s.workspaceId &&
              (!str(p.platform) || c.platform === str(p.platform)) &&
              (!str(p.bridgeId) || c.bridgeId === str(p.bridgeId)) &&
              (!str(p.status) || c.status === str(p.status)) &&
              (!q ||
                [c.contactName, c.contactHandle, c.subject, c.lastMessagePreview]
                  .filter(Boolean)
                  .join(" ")
                  .toLowerCase()
                  .includes(q)),
          )
          .sort(
            (a, b) => Date.parse(b.lastMessageAt ?? b.updatedAt) - Date.parse(a.lastMessageAt ?? a.updatedAt),
          )
          .map(strip);
        return ok(200, { conversations });
      }),
      getDeskConversation: within((s, p) => {
        const c = byC(s, p.conversationId);
        return c ? ok(200, { conversation: strip(c) }) : fail(404, "not_found", "Conversation not found");
      }),
      updateDeskConversation: within((s, p) => {
        const c = byC(s, p.conversationId);
        if (!c) return fail(404, "not_found", "Conversation not found");
        const st = str(p.status) as T.DeskConversationStatus | undefined;
        if (st && DESK_CONVERSATION_STATUSES.includes(st)) c.status = st;
        if (p.assignedUserId !== undefined) c.assignedUserId = optStr(p.assignedUserId) ?? null;
        if (p.assignedAgentId !== undefined) c.assignedAgentId = optStr(p.assignedAgentId) ?? null;
        const ov = str(p.autoReplyOverride) as T.DeskAutoReplyOverride | undefined;
        if (ov && DESK_AUTO_REPLY_OVERRIDES.includes(ov)) c.autoReplyOverride = ov;
        if (p.markRead === true) c.unreadCount = 0;
        c.updatedAt = this.host.now().toISOString();
        this.host.emit(s.workspaceId, {
          type: "desk.conversation_updated",
          conversationId: c.id,
          bridgeId: c.bridgeId,
        });
        return ok(200, { conversation: strip(c) });
      }),
      listDeskMessages: within((s, p) => {
        const c = byC(s, p.conversationId);
        if (!c) return fail(404, "not_found", "Conversation not found");
        const all = this.messages
          .filter((m) => m.workspaceId === s.workspaceId && m.conversationId === c.id)
          .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id));
        const end = str(p.before) ? all.findIndex((m) => m.id === str(p.before)) : all.length;
        const sliceEnd = end === -1 ? all.length : end;
        const start = Math.max(0, sliceEnd - Math.max(1, Math.min(Number(p.limit) || 30, this.pageLimit)));
        const page = all.slice(start, sliceEnd);
        return ok(200, { messages: page.map(strip), nextBefore: start > 0 ? (page[0]?.id ?? null) : null });
      }),
      createDeskMessage: within((s, p) => {
        const c = byC(s, p.conversationId);
        if (!c) return fail(404, "not_found", "Conversation not found");
        const direction = str(p.direction);
        const body = str(p.body)?.trim();
        if ((direction !== "outbound" && direction !== "internal_note") || !body)
          return fail(400, "invalid_request", "Invalid message");
        const b = this.bridges.find((each) => each.id === c.bridgeId);
        if (direction === "outbound" && b) {
          if (!b.enabled) return fail(409, "desk.bridge_paused", "Bridge is paused");
          if (b.destinationEpoch !== c.destinationEpoch)
            return fail(409, "desk.destination_changed", "Destination changed");
        }
        const now = this.host.now().toISOString();
        const id = this.host.id("dmsg");
        const m: StoredMessage = {
          id,
          workspaceId: s.workspaceId,
          conversationId: c.id,
          bridgeId: c.bridgeId,
          destinationEpoch: c.destinationEpoch,
          direction,
          senderType: "person",
          senderId: s.user.id,
          senderName: s.user.name,
          body,
          attachments: [],
          externalMessageId: direction === "outbound" ? `ext_${id}` : null,
          untrustedMeta: null,
          deliveryStatus: direction === "internal_note" ? "internal" : "sent",
          deliveryAttempts: direction === "outbound" ? 1 : 0,
          deliveryError: null,
          runId: null,
          createdAt: now,
          updatedAt: now,
        };
        this.messages.push(m);
        if (direction === "outbound") {
          c.lastMessageAt = now;
          c.lastMessagePreview = body;
        }
        c.updatedAt = now;
        this.host.emit(s.workspaceId, {
          type: "desk.message_created",
          conversationId: c.id,
          messageId: id,
          bridgeId: c.bridgeId,
        });
        return ok(201, { message: strip(m) });
      }),
      retryDeskMessage: within((s, p) => {
        const m = this.messages.find(
          (x) =>
            x.workspaceId === s.workspaceId &&
            x.conversationId === str(p.conversationId) &&
            x.id === str(p.messageId),
        );
        if (!m) return fail(404, "not_found", "Message not found");
        if (m.deliveryStatus !== "failed")
          return fail(409, "desk.retry_not_allowed", "Only failed messages can be retried");
        m.deliveryStatus = "sent";
        m.deliveryAttempts += 1;
        m.deliveryError = null;
        m.updatedAt = this.host.now().toISOString();
        this.host.emit(s.workspaceId, {
          type: "desk.conversation_updated",
          conversationId: m.conversationId,
          bridgeId: m.bridgeId,
        });
        return ok(200, { message: strip(m) });
      }),
      createDeskDraft: within((s, p) => {
        const c = byC(s, p.conversationId);
        if (!c) return fail(404, "not_found", "Conversation not found");
        const agentId = str(p.agentId) ?? c.assignedAgentId ?? this.host.agents(s.workspaceId)[0]?.id;
        return agentId
          ? ok(200, {
              draft: {
                text: `Olá ${c.contactName ?? c.contactHandle}, já conferi seu pedido e sigo à disposição com o boleto atualizado.`,
                agentId,
                runId: this.host.id("run"),
              },
            })
          : fail(409, "desk.no_agent", "No agent assigned");
      }),
    };
  }
}
