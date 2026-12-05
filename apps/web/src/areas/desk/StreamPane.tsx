import { useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import type * as T from "@vanr/contract";
import { can, DESK_AUTO_REPLY_OVERRIDES, DESK_CONVERSATION_STATUSES } from "@vanr/contract";
import * as UI from "@vanr/ui";
import { ArrowLeft, Lock, PanelRight, RotateCcw, Send, Sparkles } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { AppLink, useGo } from "../../app/navigation.tsx";
import { useDocumentTitle, useErrorMessage } from "../../app/screens.tsx";
import { useMediaQuery } from "../../frame/hooks.ts";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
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
const DELIVERY_TONE: Partial<Record<T.DeskDeliveryStatus, "ok" | "bad" | "warn">> = {
  sent: "ok",
  failed: "bad",
  ambiguous: "warn",
};

function mergeMessages(a: readonly T.DeskMessage[], b: readonly T.DeskMessage[]): T.DeskMessage[] {
  const map = new Map<string, T.DeskMessage>();
  for (const m of a) map.set(m.id, m);
  for (const m of b) map.set(m.id, m);
  return [...map.values()].sort(
    (x, y) => Date.parse(x.createdAt) - Date.parse(y.createdAt) || x.id.localeCompare(y.id),
  );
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
  const wide = useMediaQuery("(min-width: 1120px)");
  const [contextOpen, setContextOpen] = useState(wide);
  const [mode, setMode] = useState<Mode>("outbound");
  const [draft, setDraft] = useState("");
  const [older, setOlder] = useState<T.DeskMessage[]>([]);
  const [olderCursor, setOlderCursor] = useState<string | null | undefined>(undefined);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const markedRef = useRef<string | null>(null);

  const convQuery = useApiQuery("getDeskConversation", { workspaceId, conversationId });
  const msgQuery = useApiQuery("listDeskMessages", {
    workspaceId,
    conversationId,
    query: { limit: PAGE_LIMIT },
  });
  const people = useApiQuery("getPeople", { workspaceId }).data ?? [];
  const agents = (useApiQuery("listAgents", { workspaceId }).data ?? []).filter((a) => a.archivedAt === null);

  const conv = convQuery.data;
  const contactTitle = conv?.contactName ?? conv?.contactHandle;
  useDocumentTitle(contactTitle ?? t("title"));

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset stream state on conversation change.
  useEffect(() => {
    setOlder([]);
    setOlderCursor(undefined);
    setDraft("");
    setMode("outbound");
    markedRef.current = null;
  }, [conversationId]);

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

  const markRead = updateConv.mutate;
  useEffect(() => {
    if (!conv || conv.unreadCount <= 0) return;
    const key = `${conv.id}:${conv.unreadCount}:${conv.lastMessageAt ?? ""}`;
    if (markedRef.current === key) return;
    markedRef.current = key;
    markRead({ workspaceId, conversationId: conv.id, body: { markRead: true } });
  }, [conv, workspaceId, markRead]);

  const messages = useMemo(
    () => mergeMessages(older, msgQuery.data?.messages ?? []),
    [older, msgQuery.data?.messages],
  );
  const nextBefore = olderCursor === undefined ? (msgQuery.data?.nextBefore ?? null) : olderCursor;
  const bridge = bridges?.find((b) => b.id === conv?.bridgeId);
  const bridgePaused = bridge !== undefined && !bridge.enabled;
  const outboundBlocked =
    bridgePaused ||
    (bridge !== undefined && conv !== undefined && bridge.destinationEpoch !== conv.destinationEpoch);

  const loadEarlier = async () => {
    if (nextBefore === null || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const page = await client.api.listDeskMessages({
        workspaceId,
        conversationId,
        query: { before: nextBefore, limit: PAGE_LIMIT },
      });
      setOlder((prev) => mergeMessages(page.messages, prev));
      setOlderCursor(page.nextBefore);
    } catch (err) {
      failToast(err);
    } finally {
      setLoadingOlder(false);
    }
  };
  const patch = (body: T.UpdateDeskConversationInput) =>
    void updateConv.mutateAsync({ workspaceId, conversationId, body }).catch(failToast);
  const send = () => {
    const body = draft.trim();
    if (!body || sendMsg.isPending || (mode === "outbound" && outboundBlocked)) return;
    void sendMsg
      .mutateAsync({ workspaceId, conversationId, body: { direction: mode, body } })
      .then(() => setDraft(""), failToast);
  };
  const onRetry = (messageId: string) =>
    void retryMsg
      .mutateAsync({ workspaceId, conversationId, messageId })
      .then(() => toast.push({ tone: "success", title: t("stream.retrySent") }), failToast);
  const suggestDraft = () => {
    if (draftMut.isPending) return;
    const agentId = conv?.assignedAgentId ?? bridge?.agentId ?? undefined;
    void draftMut
      .mutateAsync({ workspaceId, conversationId, body: agentId ? { agentId } : {} })
      .then((res) => {
        setDraft(res.text);
        toast.push({ tone: "info", title: t("composer.draftReady") });
        requestAnimationFrame(() => textareaRef.current?.focus());
      }, failToast);
  };

  if (convQuery.isPending)
    return (
      <section className="desk-stream" aria-busy="true">
        <div className="desk-pad">
          <UI.Skeleton shape="block" />
          <UI.Skeleton />
        </div>
      </section>
    );
  if (convQuery.isError || !conv) {
    return (
      <section className="desk-stream">
        <div className="desk-pad">
          <UI.ErrorState
            title={t("stream.failed")}
            description={describe(convQuery.error)}
            action={<UI.Button onClick={() => void convQuery.refetch()}>{common("action.retry")}</UI.Button>}
          />
        </div>
      </section>
    );
  }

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
      t("context.agent"),
      conv.assignedAgentId ?? NONE,
      (v) => patch({ assignedAgentId: v === NONE ? null : v }),
      [[NONE, t("stream.agentNone")], ...agents.map((a): [string, string] => [a.id, a.name])],
    ],
    [
      t("autoReply.label"),
      conv.autoReplyOverride,
      (v) => patch({ autoReplyOverride: v as T.DeskAutoReplyOverride }),
      DESK_AUTO_REPLY_OVERRIDES.map((ov) => [ov, t(`autoReply.${ov}`)]),
    ],
  ];
  const contextRows: [string, ReactNode][] = [
    [t("context.contact"), conv.contactName ?? conv.contactHandle],
    [t("context.handle"), conv.contactHandle],
    [
      t("context.platform"),
      <>
        <PlatformIcon platform={conv.platform} />
        <span>{t(`platform.${conv.platform}`)}</span>
      </>,
    ],
    ...(conv.subject ? [[t("context.subject"), conv.subject] as [string, ReactNode]] : []),
    [t("context.status"), t(`status.${conv.status}`)],
    [
      t("context.person"),
      people.find((p) => p.userId === conv.assignedUserId)?.name ?? t("stream.personNone"),
    ],
    [t("context.agent"), agents.find((a) => a.id === conv.assignedAgentId)?.name ?? t("stream.agentNone")],
    [t("autoReply.label"), t(`autoReply.${conv.autoReplyOverride}`)],
    ...(bridge
      ? [
          [
            t("context.bridge"),
            `${bridge.label} · ${t(bridge.enabled ? "bridges.state.active" : "bridges.state.paused")}`,
          ] as [string, ReactNode],
        ]
      : []),
  ];
  const contextBody = (
    <div className={!wide ? "desk-context desk-context--drawer" : undefined}>
      {wide && <h3 className="desk-strong">{t("context.title")}</h3>}
      <dl className="desk-grid">
        {contextRows.map(([l, v]) => (
          <div key={l} className="desk-context__item desk-grid">
            <dt className="desk-sm desk-muted">{l}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {can(role, "configure") && (
        <AppLink className="app-link" route="settings" params={{ workspaceId, section: "bridges" }}>
          {t("context.manageBridges")}
        </AppLink>
      )}
    </div>
  );

  return (
    <>
      <section className="desk-stream" aria-label={contactTitle ?? t("title")}>
        <header className="desk-stream__head desk-grid">
          <div className="desk-row">
            <UI.Button
              className="desk-stream__back"
              variant="ghost"
              size="sm"
              icon={<UI.Icon icon={ArrowLeft} size="sm" />}
              aria-label={t("stream.back")}
              onClick={() => void go("desk", { workspaceId })}
            />
            <div className="desk-grow">
              <div className="desk-row">
                <PlatformIcon platform={conv.platform} />
                <h2 className="desk-title desk-ellipsis">{contactTitle}</h2>
              </div>
              <span className="desk-sm desk-muted desk-ellipsis">
                {[conv.contactName ? conv.contactHandle : null, conv.subject].filter(Boolean).join(" · ") ||
                  t(`platform.${conv.platform}`)}
              </span>
            </div>
            <UI.Button
              variant="ghost"
              size="sm"
              icon={<UI.Icon icon={PanelRight} size="sm" />}
              aria-label={t("stream.contextToggle")}
              aria-expanded={contextOpen}
              onClick={() => setContextOpen((o) => !o)}
            />
          </div>
          <div className="desk-stream__controls">
            {selects.map(([lbl, val, onChange, opts]) => (
              <UI.Select key={lbl} size="sm" aria-label={lbl} value={val} onValueChange={onChange}>
                {opts.map(([v, text]) => (
                  <UI.SelectItem key={v} value={v}>
                    {text}
                  </UI.SelectItem>
                ))}
              </UI.Select>
            ))}
          </div>
        </header>

        <div className="desk-timeline desk-scroll" role="log" aria-label={t("stream.messages")}>
          {nextBefore !== null && (
            <div className="desk-row desk-earlier">
              <UI.Button
                size="sm"
                variant="secondary"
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
              action={<UI.Button onClick={() => void msgQuery.refetch()}>{common("action.retry")}</UI.Button>}
            />
          ) : (
            messages.map((m) => {
              const dKey = DELIVERY_KEY[m.deliveryStatus];
              return (
                <article key={m.id} className="desk-msg" data-direction={m.direction}>
                  <div className="desk-msg__bubble desk-grid">
                    {m.direction === "internal_note" && (
                      <div className="desk-row desk-sm desk-strong desk-warn">
                        <UI.Icon icon={Lock} size="sm" />
                        <span>{t("stream.internalLabel")}</span>
                      </div>
                    )}
                    <div className="desk-row desk-wrap desk-between desk-sm desk-muted">
                      <span className="desk-row desk-strong">
                        <span>{m.senderName ?? contactTitle}</span>
                        {m.senderType === "agent" && <span>· {t("context.agent")}</span>}
                      </span>
                      <time className="desk-time" dateTime={m.createdAt}>
                        {ago(m.createdAt)}
                      </time>
                    </div>
                    <p className="desk-msg__body">{m.body}</p>
                    {m.attachments.length > 0 && (
                      <ul className="desk-list desk-row desk-wrap desk-sm desk-muted">
                        {m.attachments.map((a) => (
                          <li key={`${a.url ?? ""}:${a.name ?? ""}:${a.kind}:${a.size ?? 0}`}>
                            {a.name ?? a.kind}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                  {m.direction === "outbound" && dKey && (
                    <div
                      className="desk-tone desk-row desk-wrap desk-sm desk-muted"
                      data-tone={DELIVERY_TONE[m.deliveryStatus]}
                    >
                      <span>{t(dKey)}</span>
                      {m.deliveryStatus === "failed" && m.deliveryError && <span>· {m.deliveryError}</span>}
                      {m.deliveryStatus === "ambiguous" && (
                        <span>· {t("stream.delivery.ambiguousHint")}</span>
                      )}
                      {m.deliveryStatus === "failed" && (
                        <UI.Button
                          size="sm"
                          variant="ghost"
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

        <div className="desk-composer-wrap desk-grid">
          {outboundBlocked && (
            <UI.Callout tone="warning">
              {t(bridgePaused ? "composer.pausedNotice" : "composer.epochNotice")}
            </UI.Callout>
          )}
          <form
            className="desk-composer desk-grid"
            data-mode={mode}
            onSubmit={(e) => {
              e.preventDefault();
              send();
            }}
          >
            <div className="desk-row desk-wrap desk-between">
              <div
                className="desk-seg desk-composer__modes"
                role="tablist"
                aria-label={t("composer.modeLabel")}
              >
                <button
                  type="button"
                  role="tab"
                  className="desk-seg__item"
                  aria-selected={mode === "outbound"}
                  onClick={() => setMode("outbound")}
                >
                  {t("composer.mode.outbound")}
                </button>
                <button
                  type="button"
                  role="tab"
                  className="desk-seg__item"
                  aria-selected={mode === "internal_note"}
                  onClick={() => setMode("internal_note")}
                >
                  <UI.Icon icon={Lock} size="sm" />
                  <span>{t("composer.mode.internal_note")}</span>
                </button>
              </div>
              {mode === "internal_note" && (
                <span className="desk-row desk-sm desk-strong desk-warn">
                  <UI.Icon icon={Lock} size="sm" />
                  <span>{t("stream.internalLabel")}</span>
                </span>
              )}
            </div>
            <UI.Textarea
              ref={textareaRef}
              rows={3}
              aria-label={t(`composer.mode.${mode}`)}
              placeholder={t(`composer.placeholder.${mode}`)}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  send();
                }
              }}
            />
            <div className="desk-row desk-wrap desk-between">
              <UI.Button
                size="sm"
                variant="secondary"
                icon={<UI.Icon icon={Sparkles} size="sm" />}
                loading={draftMut.isPending}
                onClick={suggestDraft}
              >
                {t("composer.suggestDraft")}
              </UI.Button>
              <UI.Button
                type="submit"
                size="sm"
                variant="primary"
                icon={<UI.Icon icon={mode === "internal_note" ? Lock : Send} size="sm" />}
                loading={sendMsg.isPending}
                disabled={!draft.trim() || (mode === "outbound" && outboundBlocked)}
              >
                {t(`composer.submit.${mode}`)}
              </UI.Button>
            </div>
          </form>
        </div>
      </section>
      {wide ? (
        contextOpen && (
          <aside className="desk-context" aria-label={t("context.title")}>
            {contextBody}
          </aside>
        )
      ) : (
        <UI.Drawer open={contextOpen} onOpenChange={setContextOpen}>
          <UI.DrawerContent title={t("context.title")}>{contextBody}</UI.DrawerContent>
        </UI.Drawer>
      )}
    </>
  );
}
