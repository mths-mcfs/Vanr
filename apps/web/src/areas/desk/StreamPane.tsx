import { isApiError } from "@vanr/client";
import { useApiMutation, useApiQuery, useRealtimeEvent, useVanrClient } from "@vanr/client/react";
import type * as T from "@vanr/contract";
import { can, DESK_AUTO_REPLY_OVERRIDES, DESK_CONVERSATION_STATUSES } from "@vanr/contract";
import * as UI from "@vanr/ui";
import { ArrowLeft, ArrowUp, Lock, PanelRight, RotateCcw, Sparkles, X } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AppLink, useGo } from "../../app/navigation.tsx";
import { useDocumentTitle, useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { useSession } from "../../session/react.tsx";
import { ConversationStatus, SectorIdentity } from "./ConversationStatusChips.tsx";
import { PlatformIcon } from "./PlatformIcon.tsx";

const PAGE_LIMIT = 30;
const NONE = "__none__";
type Mode = "outbound" | "internal_note";
const DELIVERY_KEY: Partial<
  Record<
    T.DeskDeliveryStatus,
    `stream.delivery.${"pending" | "sending" | "sent" | "failed" | "ambiguous" | "revoked"}`
  >
> = {
  pending: "stream.delivery.pending",
  sending: "stream.delivery.sending",
  sent: "stream.delivery.sent",
  failed: "stream.delivery.failed",
  ambiguous: "stream.delivery.ambiguous",
  revoked: "stream.delivery.revoked",
};

const NEAR_BOTTOM_PX = 64;

type HistoryState = {
  conversationId: string;
  byId: Map<string, T.DeskMessage>;
  oldestCursor: string | null | undefined;
  syncedData: T.DeskMessagePage | undefined;
};

function emptyHistory(conversationId: string): HistoryState {
  return {
    conversationId,
    byId: new Map(),
    oldestCursor: undefined,
    syncedData: undefined,
  };
}

function compareMessages(x: T.DeskMessage, y: T.DeskMessage): number {
  return Date.parse(x.createdAt) - Date.parse(y.createdAt) || x.id.localeCompare(y.id);
}

export function StreamPane({
  workspaceId,
  conversationId,
  role,
  bridges,
}: {
  workspaceId: string;
  conversationId: string;
  role: T.Role;
  bridges: readonly T.DeskBridge[] | undefined;
}) {
  const t = useMessages("desk");
  const common = useMessages("common");
  const describe = useErrorMessage("desk");
  const toast = UI.useToast();
  const go = useGo();
  const ago = useRelativeTime();
  const client = useVanrClient();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [mode, setMode] = useState<Mode>("outbound");
  const [draftsByConv, setDraftsByConv] = useState<Record<string, Record<Mode, string>>>({});
  const [history, setHistory] = useState<HistoryState>(() => emptyHistory(conversationId));
  const [loadingOlder, setLoadingOlder] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const timelineRef = useRef<HTMLDivElement>(null);
  const markedRef = useRef<string | null>(null);
  const mountedConvRef = useRef<string | null>(conversationId);
  const modeRef = useRef<Mode>(mode);
  modeRef.current = mode;
  const draftSeqRef = useRef(0);
  const draftReqRef = useRef<{ seq: number; conversationId: string; startMode: Mode } | null>(null);
  const historyEpochRef = useRef(0);
  const reconcilingRef = useRef(false);
  const reconcileQueuedRef = useRef(false);
  const reconcileAfterLatestRef = useRef(false);
  const prevLatestIdsRef = useRef<Set<string>>(new Set());
  const reconcileRef = useRef<(targetIds?: readonly string[]) => Promise<void>>(async () => {});
  const initialScrolledConvRef = useRef<string | null>(null);
  const nearBottomRef = useRef(true);
  const forceBottomRef = useRef(false);
  const prevLastIdRef = useRef<string | null>(null);
  const pendingPrependRef = useRef<{
    scrollHeight: number;
    scrollTop: number;
    firstId: string | undefined;
  } | null>(null);

  const convQuery = useApiQuery("getDeskConversation", { workspaceId, conversationId });
  const msgQuery = useApiQuery("listDeskMessages", {
    workspaceId,
    conversationId,
    query: { limit: PAGE_LIMIT },
  });
  const people = useApiQuery("getPeople", { workspaceId }).data ?? [];

  const conv = convQuery.data;
  // A draft runs on the bridge's sector, its key and budget: only the sector's members and workspace admins ask for
  // one (the server refuses anyone else), and a bridge bound to no sector has no one to write it.
  const admin = can(role, "configure");
  const meId = useSession().me?.user.id ?? "";
  const draftSectorId =
    conv?.runtime?.sectorId ?? bridges?.find((b) => b.id === conv?.bridgeId)?.sectorId ?? null;
  const sectorMembers = useApiQuery(
    "listSectorMembers",
    { workspaceId, sectorId: draftSectorId ?? "" },
    { enabled: draftSectorId !== null && !admin },
  );
  // A failed refetch keeps the last list beside its error: a 403 (taken out of the sector since) means outside at
  // once, so the list is trusted only while no error stands. Any other failure is said apart, with a retry.
  const inSector = !sectorMembers.isError && sectorMembers.data?.some((m) => m.userId === meId) === true;
  const drafting: "ok" | "no_sector" | "outside" | "checking" | "unchecked" =
    draftSectorId === null
      ? "no_sector"
      : admin || inSector
        ? "ok"
        : sectorMembers.isError
          ? isApiError(sectorMembers.error) && sectorMembers.error.status === 403
            ? "outside"
            : "unchecked"
          : sectorMembers.isPending
            ? "checking"
            : "outside";
  const contactTitle = conv?.contactName ?? conv?.contactHandle;
  useDocumentTitle(contactTitle ?? t("title"));

  useEffect(() => {
    mountedConvRef.current = conversationId;
    draftReqRef.current = null;
    historyEpochRef.current += 1;
    reconcilingRef.current = false;
    reconcileQueuedRef.current = false;
    reconcileAfterLatestRef.current = false;
    prevLatestIdsRef.current = new Set();
    initialScrolledConvRef.current = null;
    nearBottomRef.current = true;
    forceBottomRef.current = false;
    prevLastIdRef.current = null;
    pendingPrependRef.current = null;
    setHistory(emptyHistory(conversationId));
    setLoadingOlder(false);
    setMode("outbound");
    markedRef.current = null;
    return () => {
      mountedConvRef.current = null;
      draftReqRef.current = null;
    };
  }, [conversationId]);

  useEffect(() => {
    const page = msgQuery.data;
    if (!page) return;
    const nextLatestIds = new Set(page.messages.map((m) => m.id));
    const prevLatestIds = prevLatestIdsRef.current;
    const evictedUnsettled = messagesRef.current
      .filter(
        (m) =>
          m.direction === "outbound" &&
          prevLatestIds.has(m.id) &&
          !nextLatestIds.has(m.id) &&
          (m.deliveryStatus === "pending" || m.deliveryStatus === "sending" || m.deliveryStatus === "failed"),
      )
      .map((m) => m.id);
    prevLatestIdsRef.current = nextLatestIds;
    latestIdsRef.current = nextLatestIds;
    setHistory((prev) => {
      const base = prev.conversationId === conversationId ? prev : emptyHistory(conversationId);
      const nextById = new Map(base.byId);
      for (const m of page.messages) nextById.set(m.id, m);
      return {
        conversationId,
        byId: nextById,
        oldestCursor: base.oldestCursor === undefined ? page.nextBefore : base.oldestCursor,
        syncedData: page,
      };
    });
    const hadRealtime = reconcileAfterLatestRef.current;
    reconcileAfterLatestRef.current = false;
    if (evictedUnsettled.length > 0) {
      void reconcileRef.current(evictedUnsettled);
    } else if (hadRealtime) {
      void reconcileRef.current();
    }
  }, [conversationId, msgQuery.data]);

  const setDraftFor = (cid: string, targetMode: Mode, value: string) =>
    setDraftsByConv((cur) => {
      const existing = cur[cid] ?? { outbound: "", internal_note: "" };
      return { ...cur, [cid]: { ...existing, [targetMode]: value } };
    });

  const upsertMessages = (
    cid: string,
    rows: readonly T.DeskMessage[],
    olderUpdate?: { nextBefore: string | null },
    onlyExisting = false,
  ) => {
    setHistory((prev) => {
      const base = prev.conversationId === cid ? prev : emptyHistory(cid);
      const nextById = new Map(base.byId);
      for (const m of rows) {
        if (!onlyExisting || nextById.has(m.id)) nextById.set(m.id, m);
      }
      return {
        conversationId: cid,
        byId: nextById,
        oldestCursor: olderUpdate ? olderUpdate.nextBefore : base.oldestCursor,
        syncedData: base.syncedData,
      };
    });
  };

  const invConv = () => [
    { method: "listDeskConversations" as const, args: { workspaceId } },
    { method: "getDeskConversation" as const, args: { workspaceId, conversationId } },
  ];
  const updateConv = useApiMutation("updateDeskConversation", { invalidates: invConv });
  const sendMsg = useApiMutation("createDeskMessage", {
    invalidates: () => [
      ...invConv(),
      { method: "listDeskMessages" as const, args: { workspaceId, conversationId } },
    ],
  });
  const retryMsg = useApiMutation("retryDeskMessage", {
    invalidates: () => [{ method: "listDeskMessages" as const, args: { workspaceId, conversationId } }],
  });
  const draftMut = useApiMutation("createDeskDraft");
  const failToast = (err: unknown) => toast.push({ tone: "danger", title: describe(err) });
  const describeDraftError = (err: unknown) => {
    if (isApiError(err) && err.code === "invalid_request" && err.params?.field === "sectorId")
      return t("composer.draftNoSector");
    if (isApiError(err) && err.status === 403) return t("composer.draftOutside");
    return describe(err);
  };

  const markRead = updateConv.mutate;
  useEffect(() => {
    if (!conv || conv.unreadCount <= 0) return;
    const key = `${conv.id}:${conv.unreadCount}:${conv.lastMessageAt ?? ""}`;
    if (markedRef.current === key) return;
    markedRef.current = key;
    markRead({ workspaceId, conversationId: conv.id, body: { markRead: true } });
  }, [conv, workspaceId, markRead]);

  const messages = useMemo(() => {
    const active = history.conversationId === conversationId ? history : emptyHistory(conversationId);
    const merged = new Map(active.byId);
    if (msgQuery.data && active.syncedData !== msgQuery.data) {
      for (const m of msgQuery.data.messages) merged.set(m.id, m);
    }
    return [...merged.values()].sort(compareMessages);
  }, [history, conversationId, msgQuery.data]);
  const messagesRef = useRef<T.DeskMessage[]>(messages);
  messagesRef.current = messages;
  const latestIdsRef = useRef<Set<string>>(new Set());
  latestIdsRef.current = new Set((msgQuery.data?.messages ?? []).map((m) => m.id));

  const nextBefore =
    history.conversationId === conversationId && history.oldestCursor !== undefined
      ? history.oldestCursor
      : (msgQuery.data?.nextBefore ?? null);
  const bridge = bridges?.find((b) => b.id === conv?.bridgeId);
  const bridgePaused = bridge !== undefined && !bridge.enabled;
  const outboundBlocked =
    bridgePaused ||
    (bridge !== undefined && conv !== undefined && bridge.destinationEpoch !== conv.destinationEpoch);
  const activeDraft = draftsByConv[conversationId]?.[mode] ?? "";

  const reconcileOlderMessages = async (targetIds?: readonly string[]) => {
    if (reconcilingRef.current) {
      reconcileQueuedRef.current = true;
      return;
    }
    const reqConvId = conversationId;
    const reqEpoch = historyEpochRef.current;
    const all = messagesRef.current;
    const latestIds = latestIdsRef.current;
    const wanted = new Set<string>(
      targetIds ??
        all
          .filter(
            (m) =>
              m.direction === "outbound" &&
              !latestIds.has(m.id) &&
              (m.deliveryStatus === "pending" ||
                m.deliveryStatus === "sending" ||
                m.deliveryStatus === "failed"),
          )
          .map((m) => m.id),
    );
    if (wanted.size === 0) return;
    reconcilingRef.current = true;
    try {
      let idx = all.length - 1;
      let guard = 0;
      while (wanted.size > 0 && idx >= 0 && guard < 10) {
        const candidate = all[idx];
        if (!candidate || !wanted.has(candidate.id)) {
          idx -= 1;
          continue;
        }
        const after = all[idx + 1];
        if (!after) break;
        guard += 1;
        const page = await client.api.listDeskMessages({
          workspaceId,
          conversationId: reqConvId,
          query: { before: after.id, limit: PAGE_LIMIT },
        });
        if (mountedConvRef.current !== reqConvId || historyEpochRef.current !== reqEpoch) return;
        if (page.messages.length > 0) upsertMessages(reqConvId, page.messages, undefined, true);
        for (const m of page.messages) wanted.delete(m.id);
        wanted.delete(candidate.id);
        idx -= 1;
      }
    } catch {
      // Non-fatal reconciliation; next manual or realtime refresh retries.
    } finally {
      reconcilingRef.current = false;
      if (
        reconcileQueuedRef.current &&
        mountedConvRef.current === reqConvId &&
        historyEpochRef.current === reqEpoch
      ) {
        reconcileQueuedRef.current = false;
        void reconcileOlderMessages();
      }
    }
  };

  reconcileRef.current = reconcileOlderMessages;

  useRealtimeEvent("desk.conversation_updated", (event) => {
    if (event.payload.conversationId !== conversationId) return;
    reconcileAfterLatestRef.current = true;
    void reconcileOlderMessages();
  });
  // A handoff or a run of this conversation changes its status chips; their signals don't name the conversation.
  useRealtimeEvent("decision.updated", () => void convQuery.refetch());
  useRealtimeEvent("process.run_updated", () => void convQuery.refetch());

  useLayoutEffect(() => {
    const el = timelineRef.current;
    if (!el || !conv || messages.length === 0) return;
    const firstId = messages[0]?.id ?? null;
    const lastId = messages[messages.length - 1]?.id ?? null;

    const prepend = pendingPrependRef.current;
    if (prepend !== null) {
      pendingPrependRef.current = null;
      if (firstId !== prepend.firstId) {
        const delta = el.scrollHeight - prepend.scrollHeight;
        el.scrollTop = Math.max(0, prepend.scrollTop + delta);
      }
      prevLastIdRef.current = lastId;
      return;
    }

    if (initialScrolledConvRef.current !== conversationId) {
      initialScrolledConvRef.current = conversationId;
      el.scrollTop = el.scrollHeight;
      nearBottomRef.current = true;
      prevLastIdRef.current = lastId;
      return;
    }

    if (forceBottomRef.current || (lastId !== prevLastIdRef.current && nearBottomRef.current)) {
      forceBottomRef.current = false;
      el.scrollTop = el.scrollHeight;
      nearBottomRef.current = true;
    }

    prevLastIdRef.current = lastId;
  }, [conversationId, conv, messages]);

  const loadEarlier = async () => {
    if (nextBefore === null || loadingOlder) return;
    const reqConvId = conversationId;
    const reqEpoch = historyEpochRef.current;
    const cursor = nextBefore;
    setLoadingOlder(true);
    try {
      const page = await client.api.listDeskMessages({
        workspaceId,
        conversationId: reqConvId,
        query: { before: cursor, limit: PAGE_LIMIT },
      });
      if (mountedConvRef.current !== reqConvId || historyEpochRef.current !== reqEpoch) return;
      const el = timelineRef.current;
      if (el && page.messages.length > 0) {
        pendingPrependRef.current = {
          scrollHeight: el.scrollHeight,
          scrollTop: el.scrollTop,
          firstId: messagesRef.current[0]?.id,
        };
      }
      upsertMessages(reqConvId, page.messages, { nextBefore: page.nextBefore });
    } catch (err) {
      if (mountedConvRef.current === reqConvId && historyEpochRef.current === reqEpoch) failToast(err);
    } finally {
      if (mountedConvRef.current === reqConvId && historyEpochRef.current === reqEpoch)
        setLoadingOlder(false);
    }
  };
  const patch = (body: T.UpdateDeskConversationInput) =>
    void updateConv.mutateAsync({ workspaceId, conversationId, body }).catch(failToast);
  const send = () => {
    const sendMode = mode;
    const sendConvId = conversationId;
    const body = (draftsByConv[sendConvId]?.[sendMode] ?? "").trim();
    if (!body || sendMsg.isPending || (sendMode === "outbound" && outboundBlocked)) return;
    void sendMsg
      .mutateAsync({ workspaceId, conversationId: sendConvId, body: { direction: sendMode, body } })
      .then(
        (created) => {
          if (mountedConvRef.current !== sendConvId) return;
          setDraftFor(sendConvId, sendMode, "");
          forceBottomRef.current = true;
          upsertMessages(sendConvId, [created]);
        },
        (err) => {
          if (mountedConvRef.current === sendConvId) failToast(err);
        },
      );
  };
  const onRetry = (messageId: string) => {
    const reqConvId = conversationId;
    void retryMsg.mutateAsync({ workspaceId, conversationId: reqConvId, messageId }).then(
      (updated) => {
        if (mountedConvRef.current !== reqConvId) return;
        upsertMessages(reqConvId, [updated]);
        toast.push({ tone: "success", title: t("stream.retrySent") });
        if (
          !latestIdsRef.current.has(updated.id) &&
          (updated.deliveryStatus === "pending" || updated.deliveryStatus === "sending")
        ) {
          void reconcileOlderMessages([updated.id]);
        }
      },
      (err) => {
        if (mountedConvRef.current === reqConvId) failToast(err);
      },
    );
  };
  const suggestDraft = () => {
    if (draftMut.isPending || drafting !== "ok") return;
    const reqConvId = conversationId;
    const reqSeq = ++draftSeqRef.current;
    const startMode = mode;
    draftReqRef.current = { seq: reqSeq, conversationId: reqConvId, startMode };
    void draftMut.mutateAsync({ workspaceId, conversationId: reqConvId, body: {} }).then(
      (res) => {
        const activeReq = draftReqRef.current;
        if (
          !activeReq ||
          activeReq.seq !== reqSeq ||
          activeReq.conversationId !== reqConvId ||
          mountedConvRef.current !== reqConvId
        ) {
          return;
        }
        draftReqRef.current = null;
        setDraftFor(reqConvId, "outbound", res.text);
        toast.push({ tone: "info", title: t("composer.draftReady") });
        if (modeRef.current === "outbound") {
          requestAnimationFrame(() => textareaRef.current?.focus());
        } else if (startMode === "internal_note") {
          setMode("outbound");
          requestAnimationFrame(() => textareaRef.current?.focus());
        }
      },
      (err) => {
        const activeReq = draftReqRef.current;
        if (
          !activeReq ||
          activeReq.seq !== reqSeq ||
          activeReq.conversationId !== reqConvId ||
          mountedConvRef.current !== reqConvId
        ) {
          return;
        }
        draftReqRef.current = null;
        toast.push({ tone: "danger", title: describeDraftError(err) });
      },
    );
  };

  if (convQuery.isPending)
    return (
      <section className="desk-convo" aria-busy="true">
        <div className="desk-convo__column desk-convo__loading">
          <UI.Skeleton shape="block" />
          <UI.Skeleton />
        </div>
      </section>
    );
  if (convQuery.isError || !conv) {
    return (
      <section className="desk-convo">
        <div className="desk-convo__column desk-convo__loading">
          <UI.ErrorState
            title={t("stream.failed")}
            description={describe(convQuery.error)}
            action={<UI.Button onClick={() => void convQuery.refetch()}>{common("action.retry")}</UI.Button>}
          />
        </div>
      </section>
    );
  }

  // Taking over quiets the sector in this conversation and makes it the person's; handing back lets the sector answer
  // again as the bridge says, and a conversation that waited for a person goes back to open.
  const sectorId = conv.runtime?.sectorId ?? null;
  const takenOver = conv.autoReplyOverride === "off";
  const handover =
    sectorId === null
      ? null
      : takenOver
        ? {
            label: t("stream.handBack"),
            body: {
              autoReplyOverride: "inherit",
              ...(conv.status === "pending" && { status: "open" }),
            } satisfies T.UpdateDeskConversationInput,
          }
        : {
            label: t("stream.takeOver"),
            body: {
              autoReplyOverride: "off",
              ...(meId !== "" && { assignedUserId: meId }),
            } satisfies T.UpdateDeskConversationInput,
          };

  const selects: [string, string, (v: string) => void, [string, string][]][] = [
    [
      t("context.status"),
      conv.status,
      (v) => patch({ status: v as T.DeskConversationStatus }),
      DESK_CONVERSATION_STATUSES.map((s) => [s, t(`status.${s}`)]),
    ],
    [
      t("context.person"),
      conv.assignedUserId ?? NONE,
      (v) => patch({ assignedUserId: v === NONE ? null : v }),
      [[NONE, t("stream.personNone")], ...people.map((p): [string, string] => [p.userId, p.name])],
    ],
    [
      t("autoReply.label"),
      conv.autoReplyOverride,
      (v) => patch({ autoReplyOverride: v as T.DeskAutoReplyOverride }),
      DESK_AUTO_REPLY_OVERRIDES.map((ov) => [ov, t(`autoReply.${ov}`)]),
    ],
  ];

  return (
    <>
      <section className="desk-convo" aria-label={contactTitle ?? t("title")}>
        <header className="desk-convo__bar">
          <UI.Button
            className="desk-convo__back"
            variant="ghost"
            size="sm"
            icon={<UI.Icon icon={ArrowLeft} size="sm" />}
            aria-label={t("stream.back")}
            onClick={() => void go("desk", { workspaceId })}
          />
          <h2 className="desk-convo__name">{contactTitle}</h2>
          {handover && (
            <UI.Button
              variant="primary"
              size="sm"
              loading={updateConv.isPending && updateConv.variables?.body.autoReplyOverride !== undefined}
              onClick={() => patch(handover.body)}
            >
              {handover.label}
            </UI.Button>
          )}
          <UI.Button
            variant="ghost"
            size="sm"
            icon={<UI.Icon icon={PanelRight} size="sm" />}
            aria-label={t("stream.details")}
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen(true)}
          />
        </header>

        <div
          ref={timelineRef}
          className="desk-convo__scroll"
          role="log"
          aria-label={t("stream.messages")}
          onScroll={(e) => {
            const el = e.currentTarget;
            nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
          }}
        >
          <div className="desk-convo__column desk-timeline">
            {nextBefore !== null && (
              <div className="desk-earlier">
                <UI.Button
                  size="sm"
                  variant="quiet"
                  loading={loadingOlder}
                  onClick={() => void loadEarlier()}
                >
                  {t("stream.loadEarlier")}
                </UI.Button>
              </div>
            )}
            {msgQuery.isPending && messages.length === 0 ? (
              <UI.Skeleton shape="block" />
            ) : msgQuery.isError && messages.length === 0 ? (
              <UI.ErrorState
                title={t("stream.messagesFailed")}
                description={describe(msgQuery.error)}
                action={
                  <UI.Button onClick={() => void msgQuery.refetch()}>{common("action.retry")}</UI.Button>
                }
              />
            ) : (
              messages.map((m, i) => {
                const dKey = m.direction === "outbound" ? DELIVERY_KEY[m.deliveryStatus] : undefined;
                const prev = messages[i - 1];
                const sameAuthor =
                  prev !== undefined && prev.direction === m.direction && prev.senderName === m.senderName;
                return (
                  <article
                    key={m.id}
                    className="desk-msg"
                    data-direction={m.direction}
                    data-follows={sameAuthor || undefined}
                  >
                    {m.direction === "internal_note" && (
                      <p className="desk-msg__note">
                        <UI.Icon icon={Lock} size="sm" />
                        <span>{t("stream.internalLabel")}</span>
                      </p>
                    )}
                    <p className="desk-msg__body">{m.body}</p>
                    {m.attachments.length > 0 && (
                      <ul className="desk-msg__files">
                        {m.attachments.map((a) => (
                          <li key={`${a.id ?? ""}:${a.url ?? ""}:${a.name ?? ""}:${a.kind}:${a.size ?? 0}`}>
                            {a.name ?? a.kind}
                          </li>
                        ))}
                      </ul>
                    )}
                    <p className="desk-msg__meta">
                      <span>{m.senderName ?? contactTitle}</span>
                      {m.senderType === "agent" && <span>{t("stream.automatic")}</span>}
                      <time dateTime={m.createdAt}>{ago(m.createdAt)}</time>
                    </p>
                    {dKey && m.deliveryStatus !== "sent" && (
                      <div
                        className="desk-msg__state"
                        data-tone={m.deliveryStatus === "failed" ? "danger" : undefined}
                      >
                        <span>{t(dKey)}</span>
                        {m.deliveryStatus === "failed" && m.deliveryError && <span>{m.deliveryError}</span>}
                        {m.deliveryStatus === "ambiguous" && (
                          <span>{t("stream.delivery.ambiguousHint")}</span>
                        )}
                        {m.deliveryStatus === "failed" && (
                          <UI.Button
                            size="sm"
                            variant="quiet"
                            icon={<UI.Icon icon={RotateCcw} size="sm" />}
                            loading={retryMsg.isPending && retryMsg.variables?.messageId === m.id}
                            onClick={() => onRetry(m.id)}
                          >
                            {t("stream.retry")}
                          </UI.Button>
                        )}
                      </div>
                    )}
                  </article>
                );
              })
            )}
          </div>
        </div>

        <div className="desk-convo__column desk-convo__foot">
          <ConversationStatus workspaceId={workspaceId} conversation={conv} />
          {outboundBlocked && (
            <p className="desk-convo__notice">
              {t(bridgePaused ? "composer.pausedNotice" : "composer.epochNotice")}
            </p>
          )}
          <form
            className="desk-composer"
            data-mode={mode}
            onSubmit={(e) => {
              e.preventDefault();
              send();
            }}
          >
            {mode === "internal_note" && (
              <p className="desk-msg__note">
                <UI.Icon icon={Lock} size="sm" />
                <span>{t("stream.internalLabel")}</span>
              </p>
            )}
            <UI.Textarea
              ref={textareaRef}
              className="desk-composer__input"
              rows={2}
              aria-label={t(`composer.mode.${mode}`)}
              placeholder={t(`composer.placeholder.${mode}`)}
              value={activeDraft}
              onChange={(e) => setDraftFor(conversationId, mode, e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  send();
                }
              }}
            />
            {(drafting === "no_sector" || drafting === "outside") && (
              <p className="desk-composer__hint">
                {t(drafting === "no_sector" ? "composer.draftNoSector" : "composer.draftOutside")}
              </p>
            )}
            {drafting === "unchecked" && (
              <p className="desk-composer__hint" role="alert">
                {t("composer.draftUnchecked")}{" "}
                <button
                  type="button"
                  className="app-link-button"
                  onClick={() => void sectorMembers.refetch()}
                >
                  {common("action.retry")}
                </button>
              </p>
            )}
            <div className="desk-composer__tools">
              <UI.Switch
                label={t("composer.mode.internal_note")}
                checked={mode === "internal_note"}
                onCheckedChange={(on) => setMode(on ? "internal_note" : "outbound")}
              />
              <UI.Button
                size="sm"
                variant="quiet"
                icon={<UI.Icon icon={Sparkles} size="sm" />}
                loading={draftMut.isPending}
                disabled={drafting !== "ok"}
                onClick={suggestDraft}
              >
                {t("composer.suggestDraft")}
              </UI.Button>
              <UI.Button
                type="submit"
                className="desk-composer__send"
                variant="primary"
                icon={<UI.Icon icon={mode === "internal_note" ? Lock : ArrowUp} size="sm" />}
                aria-label={t(`composer.submit.${mode}`)}
                title={t(`composer.submit.${mode}`)}
                loading={sendMsg.isPending}
                disabled={!activeDraft.trim() || (mode === "outbound" && outboundBlocked)}
              />
            </div>
          </form>
        </div>
      </section>
      <UI.Drawer open={detailsOpen} onOpenChange={setDetailsOpen}>
        <UI.DrawerContent side="right" title={t("details.title")} className="desk-details">
          <div className="desk-details__bar">
            <UI.DrawerClose asChild>
              <UI.Button
                variant="ghost"
                size="sm"
                icon={<UI.Icon icon={X} size="sm" />}
                aria-label={common("action.close")}
              />
            </UI.DrawerClose>
          </div>
          <UI.Group>
            <SectorIdentity workspaceId={workspaceId} conversation={conv} />
          </UI.Group>
          <UI.Group label={t("details.contact")}>
            {conv.contactName && (
              <UI.Row kind="property" title={t("context.handle")} value={conv.contactHandle} />
            )}
            {bridge ? (
              <UI.Row
                kind="property"
                title={t("context.bridge")}
                value={
                  <span className="desk-details__channel">
                    <PlatformIcon platform={conv.platform} />
                    <span className="vr-visually-hidden">{t(`platform.${conv.platform}`)}</span>
                    <span className="desk-details__text">
                      {`${bridge.label} · ${t(bridge.enabled ? "bridges.state.active" : "bridges.state.paused")}`}
                    </span>
                  </span>
                }
              />
            ) : (
              <UI.Row
                kind="property"
                title={t("context.platform")}
                value={
                  <span className="desk-details__channel">
                    <PlatformIcon platform={conv.platform} />
                    {t(`platform.${conv.platform}`)}
                  </span>
                }
              />
            )}
            {conv.subject && <UI.Row kind="property" title={t("context.subject")} value={conv.subject} />}
          </UI.Group>
          <UI.Group label={t("details.handling")}>
            {selects.map(([lbl, val, onChange, opts]) => (
              <UI.Row
                key={lbl}
                kind="property"
                title={lbl}
                value={
                  <UI.Select
                    className="desk-details__select"
                    size="sm"
                    aria-label={lbl}
                    value={val}
                    onValueChange={onChange}
                  >
                    {opts.map(([v, text]) => (
                      <UI.SelectItem key={v} value={v}>
                        {text}
                      </UI.SelectItem>
                    ))}
                  </UI.Select>
                }
              />
            ))}
          </UI.Group>
          {can(role, "configure") && (
            <UI.Group>
              <UI.Row
                kind="property"
                title={t("context.manageBridges")}
                link={<AppLink route="settings" params={{ workspaceId, section: "bridges" }} />}
              />
            </UI.Group>
          )}
        </UI.DrawerContent>
      </UI.Drawer>
    </>
  );
}
