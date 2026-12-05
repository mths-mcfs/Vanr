import { useParams } from "@tanstack/react-router";
import { useApiQuery } from "@vanr/client/react";
import {
  can,
  DESK_CONVERSATION_STATUSES,
  DESK_PLATFORMS,
  type DeskConversationStatus,
  type DeskPlatform,
} from "@vanr/contract";
import { Button, EmptyState, ErrorState, Icon, Input, Select, SelectItem, Skeleton } from "@vanr/ui";
import { Settings } from "lucide-react";
import { useState } from "react";
import { AppLink } from "../../app/navigation.tsx";
import { useDocumentTitle, useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { useSession } from "../../session/react.tsx";
import { PlatformIcon } from "./PlatformIcon.tsx";
import { StreamPane } from "./StreamPane.tsx";

const ALL = "all";

export function DeskScreen() {
  const t = useMessages("desk");
  const common = useMessages("common");
  const describe = useErrorMessage("desk");
  const ago = useRelativeTime();
  const { me } = useSession();
  const p: Record<string, unknown> = useParams({ strict: false });
  const workspaceId = typeof p.workspaceId === "string" ? p.workspaceId : "";
  const conversationId = typeof p.conversationId === "string" ? p.conversationId : undefined;
  const role = me?.workspaces.find((w) => w.id === workspaceId)?.role ?? "member";
  const canConfigure = can(role, "configure");

  const [platform, setPlatform] = useState<typeof ALL | DeskPlatform>(ALL);
  const [status, setStatus] = useState<DeskConversationStatus>("open");
  const [bridgeId, setBridgeId] = useState<string>(ALL);
  const [search, setSearch] = useState("");

  const bridges = useApiQuery("listDeskBridges", { workspaceId }, { enabled: canConfigure }).data;
  const listQuery = useApiQuery("listDeskConversations", {
    workspaceId,
    query: {
      status,
      ...(platform !== ALL && { platform }),
      ...(canConfigure && bridgeId !== ALL && { bridgeId }),
      ...(search.trim() !== "" && { q: search.trim() }),
    },
  });
  const conversations = listQuery.data ?? [];

  return (
    <div className="desk" data-has-conversation={conversationId ? "true" : undefined}>
      <section className="desk-queue" aria-label={t("queue.label")}>
        <header className="desk-queue__head desk-row desk-between">
          <h1 className="desk-title">{t("title")}</h1>
          {canConfigure && (
            <AppLink
              className="app-link"
              route="settings"
              params={{ workspaceId, section: "bridges" }}
              aria-label={t("context.manageBridges")}
              title={t("context.manageBridges")}
            >
              <Icon icon={Settings} size="sm" />
            </AppLink>
          )}
        </header>
        <div className="desk-queue__filters desk-grid">
          <Input
            type="search"
            size="sm"
            aria-label={t("queue.search")}
            placeholder={t("queue.search")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <div className="desk-seg" role="tablist" aria-label={t("queue.platformFilter")}>
            <button
              type="button"
              role="tab"
              className="desk-seg__item"
              aria-selected={platform === ALL}
              onClick={() => setPlatform(ALL)}
            >
              {t("queue.allPlatforms")}
            </button>
            {DESK_PLATFORMS.map((each) => (
              <button
                key={each}
                type="button"
                role="tab"
                className="desk-seg__item"
                aria-selected={platform === each}
                aria-label={t(`platform.${each}`)}
                title={t(`platform.${each}`)}
                onClick={() => setPlatform(each)}
              >
                <PlatformIcon platform={each} />
              </button>
            ))}
          </div>
          <div className="desk-seg" role="tablist" aria-label={t("queue.statusFilter")}>
            {DESK_CONVERSATION_STATUSES.map((s) => (
              <button
                key={s}
                type="button"
                role="tab"
                className="desk-seg__item"
                aria-selected={status === s}
                onClick={() => setStatus(s)}
              >
                {t(`status.plural.${s}`)}
              </button>
            ))}
          </div>
          {canConfigure && bridges && bridges.length > 0 && (
            <Select
              size="sm"
              aria-label={t("queue.bridgeFilter")}
              value={bridgeId}
              onValueChange={setBridgeId}
            >
              <SelectItem value={ALL}>{t("queue.allBridges")}</SelectItem>
              {bridges.map((b) => (
                <SelectItem key={b.id} value={b.id}>
                  {b.label}
                </SelectItem>
              ))}
            </Select>
          )}
        </div>
        <div className="desk-scroll">
          {listQuery.isPending ? (
            <div className="desk-pad" aria-busy="true">
              <Skeleton shape="block" />
              <Skeleton />
            </div>
          ) : listQuery.isError ? (
            <div className="desk-pad">
              <ErrorState
                title={t("queue.failed")}
                description={describe(listQuery.error)}
                action={<Button onClick={() => void listQuery.refetch()}>{common("action.retry")}</Button>}
              />
            </div>
          ) : conversations.length === 0 ? (
            <div className="desk-pad">
              <EmptyState
                title={t("queue.empty.title")}
                description={t("queue.empty.body")}
                {...(canConfigure &&
                  bridges?.length === 0 && {
                    action: (
                      <AppLink
                        className="app-link"
                        route="settings"
                        params={{ workspaceId, section: "bridges" }}
                      >
                        {t("queue.empty.setup")}
                      </AppLink>
                    ),
                  })}
              />
            </div>
          ) : (
            <ul className="desk-list">
              {conversations.map((c) => (
                <li key={c.id}>
                  <AppLink
                    className="desk-queue__row"
                    route="deskConversation"
                    params={{ workspaceId, conversationId: c.id }}
                    data-active={c.id === conversationId ? "true" : undefined}
                    data-unread={c.unreadCount > 0 ? "true" : undefined}
                  >
                    <span className="desk-icon-box">
                      <PlatformIcon platform={c.platform} />
                    </span>
                    <span className="desk-grid">
                      <span className="desk-row desk-between">
                        <span className="desk-queue__name desk-ellipsis">
                          {c.contactName ?? c.contactHandle}
                        </span>
                        <time className="desk-time desk-sm" dateTime={c.lastMessageAt ?? c.updatedAt}>
                          {ago(c.lastMessageAt ?? c.updatedAt)}
                        </time>
                      </span>
                      {c.subject && <span className="desk-sm desk-ellipsis">{c.subject}</span>}
                      <span className="desk-row desk-between">
                        <span className="desk-sm desk-muted desk-ellipsis">
                          {c.lastMessagePreview ?? t("queue.noPreview")}
                        </span>
                        {c.unreadCount > 0 && (
                          <span className="desk-unread desk-sm">
                            <span aria-hidden="true">{c.unreadCount > 99 ? "99+" : c.unreadCount}</span>
                            <span className="vr-visually-hidden">
                              {t("queue.unread", { count: c.unreadCount })}
                            </span>
                          </span>
                        )}
                      </span>
                    </span>
                  </AppLink>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>
      {conversationId ? (
        <StreamPane
          key={conversationId}
          workspaceId={workspaceId}
          conversationId={conversationId}
          role={role}
          bridges={canConfigure ? bridges : undefined}
        />
      ) : (
        <EmptyStream />
      )}
    </div>
  );
}

function EmptyStream() {
  const t = useMessages("desk");
  useDocumentTitle(t("title"));
  return (
    <section className="desk-stream">
      <div className="desk-center">
        <EmptyState title={t("stream.empty.title")} description={t("stream.empty.body")} />
      </div>
    </section>
  );
}
