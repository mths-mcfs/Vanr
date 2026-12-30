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
const fail = (status: number, code: string, message: string, params?: Record<string, unknown>) =>
  ok(status, { error: params ? { code, message, params } : { code, message } });
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const optStr = (v: unknown) => (v === null ? null : typeof v === "string" ? v : undefined);
const WS = "workspace_birchwood";
const META_PROVIDERS: ReadonlySet<T.DeskProvider> = new Set([
  "whatsapp_cloud",
  "instagram_meta",
  "messenger_meta",
]);
const MIN_SECRET_LEN = 16;

type StoredSecrets = {
  apiToken: string;
  clientToken?: string;
  webhookSecret: string;
  verifyToken?: string;
};

export class FakeDesk {
  bridges: StoredBridge[] = [];
  conversations: StoredConversation[] = [];
  messages: StoredMessage[] = [];
  pageLimit = 50;
  secretsByBridge = new Map<string, StoredSecrets>();
  sectorMembers: T.SectorMember[] = [];

  constructor(private readonly host: Host) {}

  clear(): void {
    this.bridges = [];
    this.conversations = [];
    this.messages = [];
    this.pageLimit = 50;
    this.secretsByBridge.clear();
    this.sectorMembers = [];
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
      const meta = META_PROVIDERS.has(provider);
      this.bridges.push({
        id,
        workspaceId: WS,
        platform,
        provider,
        label,
        mailConnectionId: null,
        baseUrl: null,
        accountRef: null,
        audienceMode: "allowlist",
        allowlist: [],
        blocklist: [],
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
      if (!em) {
        this.secretsByBridge.set(id, {
          apiToken: `api_${id}_seed_token`,
          webhookSecret: `whsec_${id}_seed_secret`,
          ...(meta ? { verifyToken: `vtok_${id}_seed_verify` } : {}),
        });
      }
    };
    addB("brg_wa_uazapi", "whatsapp", "uazapi", "WhatsApp Comercial", {
      baseUrl: "https://birchwood.uazapi.example",
    });
    addB("brg_wa_cloud", "whatsapp", "whatsapp_cloud", "WhatsApp Suporte Oficial", {
      accountRef: "104920384712",
      autoReplyEnabled: true,
    });
    addB("brg_ig_meta", "instagram", "instagram_meta", "Instagram @birchwoodprint", {
      accountRef: "17841400991234",
    });
    addB("brg_fb_meta", "facebook", "messenger_meta", "Facebook Birchwood Labs", {
      accountRef: "9928374651",
      enabled: false,
    });
    addB("brg_email_imap", "email", "email_imap", "Atendimento por e-mail", {
      mailConnectionId: "mail_support",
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
      unreadCount: 2,
      lastMessagePreview: "Perfeito, muito obrigada! Podem mandar o boleto atualizado também?",
    });
    addC("conv_ig_1", "brg_ig_meta", "instagram", "Studio Maré", "@studiomare.design", 22, {
      assignedUserId: "usr_jonas",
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
      lastMessagePreview: "Precisamos de proposta para 2.000 exemplares.",
    });
    addC("conv_wa_2", "brg_wa_cloud", "whatsapp", "Lucas Andrade", "+55 21 97704-1988", 420, {
      status: "resolved",
      assignedUserId: "usr_iris",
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
      if (p.baseUrl !== undefined) b.baseUrl = optStr(p.baseUrl) ?? null;
      if (p.accountRef !== undefined) b.accountRef = optStr(p.accountRef) ?? null;
      if (p.mailConnectionId !== undefined) b.mailConnectionId = optStr(p.mailConnectionId) ?? null;
      if (p.audienceMode === "allowlist" || p.audienceMode === "open") b.audienceMode = p.audienceMode;
      if (Array.isArray(p.allowlist))
        b.allowlist = p.allowlist.filter((x): x is string => typeof x === "string");
      if (Array.isArray(p.blocklist))
        b.blocklist = p.blocklist.filter((x): x is string => typeof x === "string");
      if (typeof p.autoReplyEnabled === "boolean") b.autoReplyEnabled = p.autoReplyEnabled;
      if (typeof p.enabled === "boolean") b.enabled = p.enabled;
      if (typeof p.apiToken === "string" && p.apiToken) b.apiTokenConfigured = true;
    };
    const tokUrl = (b: StoredBridge, secret: string) =>
      b.provider === "uazapi" || b.provider === "zapi" ? `${b.webhookUrl}?token=${secret}` : null;
    const secretsReply = (b: StoredBridge, webhookSecret: string, verifyToken: string | null) => ({
      bridge: strip(b),
      webhookSecret,
      verifyToken,
      tokenizedWebhookUrl: tokUrl(b, webhookSecret),
    });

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
        const em = provider === "email_imap";
        const meta = META_PROVIDERS.has(provider);
        const apiToken = str(p.apiToken)?.trim() ?? "";
        if (!em && !apiToken)
          return fail(400, "invalid_request", "API token is required", { field: "apiToken" });
        const rawWh = str(p.webhookSecret)?.trim();
        if (p.webhookSecret !== undefined && (!rawWh || rawWh.length < MIN_SECRET_LEN)) {
          return fail(400, "invalid_request", "webhookSecret must be at least 16 characters", {
            field: "webhookSecret",
          });
        }
        const rawVer = str(p.verifyToken)?.trim();
        if (p.verifyToken !== undefined && (!rawVer || rawVer.length < MIN_SECRET_LEN)) {
          return fail(400, "invalid_request", "verifyToken must be at least 16 characters", {
            field: "verifyToken",
          });
        }
        const id = this.host.id("brg");
        const now = this.host.now().toISOString();
        const webhookSecret = em ? "" : (rawWh ?? `whsec_${id}_once`);
        const verifyToken = meta ? (rawVer ?? `vtok_${id}_once`) : null;
        const clientToken = str(p.clientToken)?.trim();
        const b: StoredBridge = {
          id,
          workspaceId: s.workspaceId,
          platform,
          provider,
          label,
          mailConnectionId: null,
          baseUrl: null,
          accountRef: null,
          audienceMode: "allowlist",
          allowlist: [],
          blocklist: [],
          autoReplyEnabled: false,
          enabled: true,
          destinationEpoch: 1,
          version: 1,
          webhookUrl: em ? "" : `https://vanr.test/api/v1/desk/webhooks/${id}`,
          webhookSecretConfigured: !em,
          verifyTokenConfigured: meta,
          apiTokenConfigured: !em,
          createdAt: now,
          updatedAt: now,
        };
        patchB(b, p);
        this.bridges.push(b);
        if (!em) {
          this.secretsByBridge.set(id, {
            apiToken,
            ...(clientToken ? { clientToken } : {}),
            webhookSecret,
            ...(verifyToken ? { verifyToken } : {}),
          });
        }
        this.host.emit(s.workspaceId, { type: "desk.bridge_updated", bridgeId: id });
        return ok(201, secretsReply(b, webhookSecret, verifyToken));
      }, true),
      updateDeskBridge: within((s, p) => {
        const b = byB(s, p.bridgeId);
        if (!b) return fail(404, "not_found", "Bridge not found");
        const em = b.provider === "email_imap";
        const meta = META_PROVIDERS.has(b.provider);
        const curSec: StoredSecrets = this.secretsByBridge.get(b.id) ?? {
          apiToken: `api_${b.id}_seed_token`,
          webhookSecret: `whsec_${b.id}_seed_secret`,
          ...(meta ? { verifyToken: `vtok_${b.id}_seed_verify` } : {}),
        };
        const nextUrl = p.baseUrl !== undefined ? optStr(p.baseUrl)?.trim() || null : b.baseUrl;
        const nextRef = p.accountRef !== undefined ? optStr(p.accountRef)?.trim() || null : b.accountRef;
        const nextMail =
          p.mailConnectionId !== undefined ? (optStr(p.mailConnectionId) ?? null) : b.mailConnectionId;
        const nextTok = p.apiToken !== undefined ? (str(p.apiToken)?.trim() ?? "") : curSec.apiToken;
        if (p.apiToken !== undefined && !nextTok)
          return fail(400, "invalid_request", "API token cannot be empty", { field: "apiToken" });
        const rawWh = str(p.webhookSecret)?.trim();
        if (p.webhookSecret !== undefined && (!rawWh || rawWh.length < MIN_SECRET_LEN)) {
          return fail(400, "invalid_request", "webhookSecret must be at least 16 characters", {
            field: "webhookSecret",
          });
        }
        const rawVer = str(p.verifyToken)?.trim();
        if (p.verifyToken !== undefined && (!rawVer || rawVer.length < MIN_SECRET_LEN)) {
          return fail(400, "invalid_request", "verifyToken must be at least 16 characters", {
            field: "verifyToken",
          });
        }
        const destChanged =
          nextUrl !== b.baseUrl ||
          nextRef !== b.accountRef ||
          nextMail !== b.mailConnectionId ||
          (b.provider === "uazapi" && p.apiToken !== undefined && nextTok !== curSec.apiToken);
        if (destChanged && !em) {
          if (p.apiToken === undefined || !nextTok || nextTok === curSec.apiToken) {
            return fail(400, "invalid_request", "Changing destination requires a new, different API token", {
              field: "apiToken",
            });
          }
          if (curSec.clientToken && p.clientToken === undefined) {
            return fail(400, "invalid_request", "Update or clear clientToken on destination switch", {
              field: "clientToken",
            });
          }
        }
        const nextSec: StoredSecrets = { ...curSec };
        let rotWh: string | undefined;
        let rotVer: string | null | undefined;
        if (p.apiToken !== undefined) nextSec.apiToken = nextTok;
        if (p.clientToken !== undefined) {
          const nextClient = optStr(p.clientToken)?.trim();
          if (nextClient) nextSec.clientToken = nextClient;
          else delete nextSec.clientToken;
        }
        if (!em && (p.webhookSecret !== undefined || destChanged)) {
          const val = rawWh ?? `whsec_${b.id}_v${b.version + 1}`;
          if (destChanged && val === curSec.webhookSecret) {
            return fail(400, "invalid_request", "Changing destination requires a different webhookSecret", {
              field: "webhookSecret",
            });
          }
          nextSec.webhookSecret = val;
          if (destChanged) rotWh = val;
        }
        if (meta && (p.verifyToken !== undefined || destChanged)) {
          const val = rawVer ?? `vtok_${b.id}_v${b.version + 1}`;
          if (destChanged && val === curSec.verifyToken) {
            return fail(400, "invalid_request", "Changing destination requires a different verifyToken", {
              field: "verifyToken",
            });
          }
          nextSec.verifyToken = val;
          if (destChanged) rotVer = val;
        }
        patchB(b, p);
        if (destChanged) b.destinationEpoch += 1;
        b.version += 1;
        b.updatedAt = this.host.now().toISOString();
        if (!em) this.secretsByBridge.set(b.id, nextSec);
        this.host.emit(s.workspaceId, { type: "desk.bridge_updated", bridgeId: b.id });
        const extra = rotWh
          ? {
              webhookSecret: rotWh,
              verifyToken: rotVer ?? null,
              tokenizedWebhookUrl: tokUrl(b, rotWh),
            }
          : {};
        return ok(200, { bridge: strip(b), ...extra });
      }, true),
      deleteDeskBridge: within((s, p) => {
        const i = this.bridges.findIndex((b) => b.workspaceId === s.workspaceId && b.id === str(p.bridgeId));
        if (i === -1) return fail(404, "not_found", "Bridge not found");
        const [gone] = this.bridges.splice(i, 1);
        if (gone) {
          this.secretsByBridge.delete(gone.id);
          this.host.emit(s.workspaceId, { type: "desk.bridge_updated", bridgeId: gone.id });
        }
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
        const meta = META_PROVIDERS.has(b.provider);
        const rawWh = str(p.webhookSecret)?.trim();
        if (p.webhookSecret !== undefined && (!rawWh || rawWh.length < MIN_SECRET_LEN)) {
          return fail(400, "invalid_request", "webhookSecret must be at least 16 characters", {
            field: "webhookSecret",
          });
        }
        const rawVer = str(p.verifyToken)?.trim();
        if (p.verifyToken !== undefined && (!rawVer || rawVer.length < MIN_SECRET_LEN)) {
          return fail(400, "invalid_request", "verifyToken must be at least 16 characters", {
            field: "verifyToken",
          });
        }
        b.version += 1;
        b.updatedAt = this.host.now().toISOString();
        const curSec = this.secretsByBridge.get(b.id);
        const storedWh =
          b.provider === "email_imap"
            ? ""
            : meta
              ? (rawWh ?? curSec?.webhookSecret ?? `whsec_${b.id}_seed`)
              : (rawWh ?? `whsec_${b.id}_v${b.version}`);
        const returnedWh = b.provider === "email_imap" ? "" : meta ? (rawWh ?? "") : storedWh;
        const nextVer = meta ? (rawVer ?? `vtok_${b.id}_v${b.version}`) : null;
        if (b.provider !== "email_imap") {
          this.secretsByBridge.set(b.id, {
            apiToken: curSec?.apiToken ?? `api_${b.id}_seed_token`,
            ...(curSec?.clientToken ? { clientToken: curSec.clientToken } : {}),
            webhookSecret: storedWh,
            ...(nextVer ? { verifyToken: nextVer } : {}),
          });
        }
        this.host.emit(s.workspaceId, { type: "desk.bridge_updated", bridgeId: b.id });
        return ok(200, secretsReply(b, returnedWh, nextVer));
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
        if (!c) return fail(404, "not_found", "Conversation not found");
        // The sector the bridge answers for, as the server's single read says it; a bridge with none says nothing.
        const sectorId = this.bridges.find((b) => b.id === c.bridgeId)?.sectorId ?? null;
        const runtime: T.DeskConversationRuntime | undefined = sectorId
          ? { sectorId, sectorName: null, autoReplyStop: null, handoffDecisionId: null, processRun: null }
          : undefined;
        return ok(200, { conversation: { ...strip(c), ...(runtime && { runtime }) } });
      }),
      updateDeskConversation: within((s, p) => {
        const c = byC(s, p.conversationId);
        if (!c) return fail(404, "not_found", "Conversation not found");
        const st = str(p.status) as T.DeskConversationStatus | undefined;
        if (st && DESK_CONVERSATION_STATUSES.includes(st)) c.status = st;
        if (p.assignedUserId !== undefined) c.assignedUserId = optStr(p.assignedUserId) ?? null;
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
        const b = this.bridges.find((each) => each.workspaceId === s.workspaceId && each.id === c.bridgeId);
        // The bridge's sector drafts, never an agent; `agentId` is not read.
        const sectorId = b?.sectorId ?? null;
        if (!sectorId) {
          return fail(400, "invalid_request", "Bind this bridge to a sector before asking for a draft", {
            field: "sectorId",
          });
        }
        const member = this.sectorMembers.some((m) => m.sectorId === sectorId && m.userId === s.user.id);
        if (!can(s.role, "configure") && !member)
          return fail(403, "forbidden", "Only the sector's members and workspace admins ask for its drafts");
        return ok(200, {
          draft: {
            text: `Olá ${c.contactName ?? c.contactHandle}, já conferi seu pedido e sigo à disposição com o boleto atualizado.`,
            agentId: null,
            runId: this.host.id("run"),
          },
        });
      }),
      getDeskHealth: within((s, p) => {
        const now = this.host.now();
        const rawHours = Number(p.windowHours ?? 24);
        const windowHours = Number.isFinite(rawHours) ? Math.min(Math.max(Math.trunc(rawHours), 1), 720) : 24;
        const windowStart = new Date(now.getTime() - windowHours * 3_600_000);
        const admin = can(s.role, "configure");
        const memberSectorIds = new Set(
          this.sectorMembers.filter((m) => m.userId === s.user.id).map((m) => m.sectorId),
        );
        const sectorFilter = str(p.sectorId);
        const bridgeFilter = str(p.bridgeId);
        const visibleBridges = this.bridges.filter((b) => {
          if (b.workspaceId !== s.workspaceId) return false;
          if (!admin && (!b.sectorId || !memberSectorIds.has(b.sectorId))) return false;
          if (sectorFilter && b.sectorId !== sectorFilter) return false;
          if (bridgeFilter && b.id !== bridgeFilter) return false;
          return true;
        });
        const zeroTurns = (): T.DeskHealthTurnCounts => ({
          pending: 0,
          running: 0,
          waitingProvider: 0,
          waitingConfig: 0,
          done: 0,
          escalated: 0,
          canceled: 0,
        });
        const zeroDeliveries = (): T.DeskHealthDeliveryCounts => ({
          sent: 0,
          delivered: 0,
          read: 0,
          failed: 0,
          ambiguous: 0,
        });
        const zeroQuality = (): T.DeskHealthQualityCounts => ({
          repeatedQuestionDetected: 0,
          repeatedQuestionResolved: 0,
          noReply: 0,
          consultTeam: 0,
          intentsRejected: 0,
          intentsFailed: 0,
          pendingEffectApprovals: 0,
          driftedCatalogBridges: 0,
        });
        const totalDeliveries = zeroDeliveries();
        const totalQuality = zeroQuality();
        const buckets = new Map<string, T.DeskHealthSectorSummary>();
        for (const b of visibleBridges) {
          const sid = b.sectorId ?? null;
          const key = sid ?? "__unbound__";
          let bucket = buckets.get(key);
          if (!bucket) {
            bucket = {
              sectorId: sid,
              sectorName: sid ?? "Unbound",
              bridgeCount: 0,
              openIncidents: 0,
              credentials: [],
              turns: zeroTurns(),
              deliveries: zeroDeliveries(),
              quality: zeroQuality(),
              bridges: [],
            };
            buckets.set(key, bucket);
          }
          const d = zeroDeliveries();
          for (const m of this.messages) {
            if (m.bridgeId !== b.id || m.direction !== "outbound") continue;
            if (new Date(m.updatedAt).getTime() < windowStart.getTime()) continue;
            if (m.deliveryStatus === "sent") d.sent += 1;
            else if (m.deliveryStatus === "delivered") d.delivered += 1;
            else if (m.deliveryStatus === "read") d.read += 1;
            else if (m.deliveryStatus === "failed") d.failed += 1;
            else if (m.deliveryStatus === "ambiguous") d.ambiguous += 1;
          }
          const q = zeroQuality();
          if (b.viewFilterDrifted) q.driftedCatalogBridges = 1;
          bucket.bridges.push({
            bridgeId: b.id,
            label: b.label,
            platform: b.platform,
            provider: b.provider,
            sectorId: sid,
            sectorName: sid,
            enabled: b.enabled,
            autoReplyEnabled: b.autoReplyEnabled,
            viewFilterDrifted: Boolean(b.viewFilterDrifted),
            driftedViewIds: [],
            turns: zeroTurns(),
            deliveries: d,
            quality: q,
          });
          bucket.bridgeCount += 1;
          bucket.deliveries.sent += d.sent;
          bucket.deliveries.delivered += d.delivered;
          bucket.deliveries.read += d.read;
          bucket.deliveries.failed += d.failed;
          bucket.deliveries.ambiguous += d.ambiguous;
          bucket.quality.driftedCatalogBridges += q.driftedCatalogBridges;
          totalDeliveries.sent += d.sent;
          totalDeliveries.delivered += d.delivered;
          totalDeliveries.read += d.read;
          totalDeliveries.failed += d.failed;
          totalDeliveries.ambiguous += d.ambiguous;
          totalQuality.driftedCatalogBridges += q.driftedCatalogBridges;
        }
        return ok(200, {
          generatedAt: now.toISOString(),
          windowHours,
          windowStart: windowStart.toISOString(),
          openIncidents: 0,
          credentials: [],
          turns: zeroTurns(),
          deliveries: totalDeliveries,
          quality: totalQuality,
          driftedCatalogBridges: totalQuality.driftedCatalogBridges,
          pendingEffectApprovals: 0,
          sectors: [...buckets.values()],
        });
      }),
    };
  }
}
