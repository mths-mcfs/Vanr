import { useParams } from "@tanstack/react-router";
import { useApiQuery } from "@vanr/client/react";
import { can, DESK_PLATFORMS, type DeskConversation, type DeskPlatform } from "@vanr/contract";
import {
  Button,
  EmptyState,
  Group,
  Icon,
  Input,
  Menu,
  MenuContent,
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
  Row,
  Screen,
  Skeleton,
} from "@vanr/ui";
import { Activity, ArrowLeft, ListFilter } from "lucide-react";
import { useState } from "react";
import { z } from "zod";
import { AppLink, useSearch } from "../../app/navigation.tsx";
import { ScreenError, useDocumentTitle } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { useSession } from "../../session/react.tsx";
import { DeskHealthPanel } from "./DeskHealthPanel.tsx";
import { PlatformIcon } from "./PlatformIcon.tsx";
import { StreamPane } from "./StreamPane.tsx";

const ALL = "all";

const ViewSearch = z.object({ view: z.enum(["resolved", "health"]).optional() });
type View = z.infer<typeof ViewSearch>;
const OPEN_VIEW: View = {};

type Filters = { platform: typeof ALL | DeskPlatform; bridgeId: string; search: string };

function useQueue(workspaceId: string, resolved: boolean, canConfigure: boolean, f: Filters) {
  const query = {
    ...(f.platform !== ALL && { platform: f.platform }),
    ...(canConfigure && f.bridgeId !== ALL && { bridgeId: f.bridgeId }),
    ...(f.search.trim() !== "" && { q: f.search.trim() }),
  };
  const waiting = useApiQuery(
    "listDeskConversations",
    { workspaceId, query: { status: "pending", ...query } },
    { enabled: !resolved },
  );
  const open = useApiQuery(
    "listDeskConversations",
    { workspaceId, query: { status: "open", ...query } },
    { enabled: !resolved },
  );
  const done = useApiQuery(
    "listDeskConversations",
    { workspaceId, query: { status: "resolved", ...query } },
    { enabled: resolved },
  );
  const parts = resolved ? [done] : [waiting, open];
  return {
    pending: parts.some((q) => q.isPending),
    error: parts.find((q) => q.isError)?.error,
    retry: () => {
      for (const q of parts) if (q.isError) void q.refetch();
    },
    waiting: resolved ? [] : (waiting.data ?? []),
    rest: resolved ? (done.data ?? []) : (open.data ?? []),
  };
}

export function DeskScreen() {
  const t = useMessages("desk");
  const { me } = useSession();
  const p: Record<string, unknown> = useParams({ strict: false });
  const workspaceId = typeof p.workspaceId === "string" ? p.workspaceId : "";
  const conversationId = typeof p.conversationId === "string" ? p.conversationId : undefined;
  const role = me?.workspaces.find((w) => w.id === workspaceId)?.role ?? "member";
  const canConfigure = can(role, "configure");
  const { view } = useSearch(ViewSearch, OPEN_VIEW);
  const resolved = view === "resolved";
  const healthView = view === "health";

  const [filters, setFilters] = useState<Filters>({ platform: ALL, bridgeId: ALL, search: "" });
  const bridges = useApiQuery("listDeskBridges", { workspaceId }, { enabled: canConfigure }).data;
  const queue = useQueue(workspaceId, resolved, canConfigure, filters);
  const filtered = filters.platform !== ALL || filters.bridgeId !== ALL || filters.search.trim() !== "";

  if (conversationId)
    return (
      <div className="desk" data-conversation="open">
        <h1 className="vr-visually-hidden">{t("title")}</h1>
        <section className="desk-side" aria-label={t("queue.label")}>
          {queue.waiting.length > 0 && (
            <SideList
              label={t("queue.waiting")}
              rows={queue.waiting}
              waiting
              workspaceId={workspaceId}
              view={view}
            />
          )}
          {queue.rest.length > 0 && (
            <SideList
              label={t(resolved ? "queue.resolved" : "queue.open")}
              rows={queue.rest}
              workspaceId={workspaceId}
              view={view}
            />
          )}
        </section>
        <StreamPane
          key={conversationId}
          workspaceId={workspaceId}
          conversationId={conversationId}
          role={role}
          bridges={canConfigure ? bridges : undefined}
        />
      </div>
    );

  if (healthView)
    return (
      <div className="desk">
        <QueueTitle />
        <div className="desk-queue">
          <Screen>
            <div className="desk-queue__tools">
              <AppLink className="desk-queue__back" route="desk" params={{ workspaceId }}>
                <Icon icon={ArrowLeft} size="sm" />
                {t("queue.backToOpen")}
              </AppLink>
            </div>
            <DeskHealthPanel workspaceId={workspaceId} />
          </Screen>
        </div>
      </div>
    );

  const empty = queue.waiting.length === 0 && queue.rest.length === 0;
  return (
    <div className="desk">
      <QueueTitle />
      <section className="desk-queue" aria-label={t("queue.label")}>
        <Screen>
          <div className="desk-queue__tools">
            {resolved && (
              <AppLink className="desk-queue__back" route="desk" params={{ workspaceId }}>
                <Icon icon={ArrowLeft} size="sm" />
                {t("queue.backToOpen")}
              </AppLink>
            )}
            <Input
              type="search"
              className="desk-queue__search"
              aria-label={t("queue.search")}
              placeholder={t("queue.search")}
              value={filters.search}
              onChange={(e) => setFilters((f) => ({ ...f, search: e.target.value }))}
            />
            <FilterMenu
              filters={filters}
              setFilters={setFilters}
              bridges={canConfigure ? bridges : undefined}
            />
            <AppLink
              className="desk-queue__health-link"
              route="desk"
              params={{ workspaceId }}
              search={{ view: "health" }}
              exact
            >
              <Icon icon={Activity} size="sm" />
              {t("health.open")}
            </AppLink>
          </div>
          {queue.pending ? (
            <div className="desk-queue__loading" aria-busy="true">
              <Skeleton shape="block" />
            </div>
          ) : queue.error !== undefined ? (
            <ScreenError
              title={t("queue.failed")}
              error={queue.error}
              onRetry={queue.retry}
              namespace="desk"
            />
          ) : empty ? (
            <EmptyState
              title={t(filtered ? "queue.emptyFiltered" : resolved ? "queue.resolvedEmpty" : "queue.empty")}
              {...(canConfigure &&
                !filtered &&
                !resolved &&
                bridges?.length === 0 && {
                  action: (
                    <AppLink
                      className="app-link"
                      route="settings"
                      params={{ workspaceId, section: "bridges" }}
                    >
                      {t("queue.setup")}
                    </AppLink>
                  ),
                })}
            />
          ) : (
            <>
              {queue.waiting.length > 0 && (
                <Group list label={t("queue.waiting")}>
                  {queue.waiting.map((c) => (
                    <ConversationRow key={c.id} c={c} waiting workspaceId={workspaceId} view={view} />
                  ))}
                </Group>
              )}
              {queue.rest.length > 0 && (
                <Group list label={t(resolved ? "queue.resolved" : "queue.open")}>
                  {queue.rest.map((c) => (
                    <ConversationRow key={c.id} c={c} workspaceId={workspaceId} view={view} />
                  ))}
                </Group>
              )}
            </>
          )}
          {!resolved && !queue.pending && queue.error === undefined && (
            <Group className="desk-queue__more">
              <Row
                title={t("queue.resolved")}
                link={<AppLink route="desk" params={{ workspaceId }} search={{ view: "resolved" }} exact />}
              />
            </Group>
          )}
        </Screen>
      </section>
    </div>
  );
}

function QueueTitle() {
  const t = useMessages("desk");
  useDocumentTitle(t("title"));
  return <h1 className="vr-visually-hidden">{t("title")}</h1>;
}

function Channel({ platform }: { platform: DeskPlatform }) {
  const t = useMessages("desk");
  return (
    <span className="desk-channel">
      <PlatformIcon platform={platform} />
      <span className="vr-visually-hidden">{t(`platform.${platform}`)}</span>
    </span>
  );
}

function Unread({ count }: { count: number }) {
  const t = useMessages("desk");
  if (count <= 0) return null;
  return (
    <span className="desk-unread">
      <span className="vr-visually-hidden">{t("queue.unread", { count })}</span>
    </span>
  );
}

function ConversationRow({
  c,
  waiting = false,
  workspaceId,
  view,
}: {
  c: DeskConversation;
  waiting?: boolean;
  workspaceId: string;
  view: View["view"];
}) {
  const t = useMessages("desk");
  const ago = useRelativeTime();
  const when = c.lastMessageAt ?? c.updatedAt;
  return (
    <Row
      className="desk-conversation"
      leading={<Channel platform={c.platform} />}
      title={
        <span className="desk-conversation__who" data-unread={c.unreadCount > 0 || undefined}>
          {c.contactName ?? c.contactHandle}
        </span>
      }
      detail={c.lastMessagePreview ?? c.subject ?? t("queue.noPreview")}
      value={
        <>
          <Unread count={c.unreadCount} />
          <time dateTime={when}>{ago(when)}</time>
        </>
      }
      valueTone={waiting ? "decision" : "muted"}
      link={
        <AppLink
          route="deskConversation"
          params={{ workspaceId, conversationId: c.id }}
          {...(view && { search: { view } })}
        />
      }
    />
  );
}

function SideList({
  label,
  rows,
  waiting = false,
  workspaceId,
  view,
}: {
  label: string;
  rows: readonly DeskConversation[];
  waiting?: boolean;
  workspaceId: string;
  view: View["view"];
}) {
  const ago = useRelativeTime();
  return (
    <>
      <h2 className="desk-side__label">{label}</h2>
      <ul className="desk-side__list">
        {rows.map((c) => {
          const when = c.lastMessageAt ?? c.updatedAt;
          return (
            <li key={c.id}>
              <AppLink
                className="desk-side__row"
                route="deskConversation"
                params={{ workspaceId, conversationId: c.id }}
                {...(view && { search: { view } })}
                data-unread={c.unreadCount > 0 || undefined}
              >
                <Channel platform={c.platform} />
                <span className="desk-side__name">{c.contactName ?? c.contactHandle}</span>
                <Unread count={c.unreadCount} />
                <time
                  className="desk-side__when"
                  data-tone={waiting ? "decision" : undefined}
                  dateTime={when}
                >
                  {ago(when)}
                </time>
              </AppLink>
            </li>
          );
        })}
      </ul>
    </>
  );
}

function FilterMenu({
  filters,
  setFilters,
  bridges,
}: {
  filters: Filters;
  setFilters: (update: (f: Filters) => Filters) => void;
  bridges: readonly { id: string; label: string }[] | undefined;
}) {
  const t = useMessages("desk");
  const bridge = bridges?.find((b) => b.id === filters.bridgeId);
  const summary = [
    filters.platform !== ALL ? t(`platform.${filters.platform}`) : null,
    bridge ? bridge.label : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button
          variant="quiet"
          icon={<Icon icon={ListFilter} size="sm" />}
          aria-label={summary ? `${t("queue.filter")}: ${summary}` : t("queue.filter")}
        >
          {summary || t("queue.filter")}
        </Button>
      </MenuTrigger>
      <MenuContent align="end">
        <MenuLabel>{t("queue.platform")}</MenuLabel>
        <MenuRadioGroup
          value={filters.platform}
          onValueChange={(v) => setFilters((f) => ({ ...f, platform: v as Filters["platform"] }))}
        >
          <MenuRadioItem value={ALL}>{t("queue.allPlatforms")}</MenuRadioItem>
          {DESK_PLATFORMS.map((each) => (
            <MenuRadioItem key={each} value={each}>
              {t(`platform.${each}`)}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        {bridges && bridges.length > 0 && (
          <>
            <MenuSeparator />
            <MenuLabel>{t("queue.bridge")}</MenuLabel>
            <MenuRadioGroup
              value={filters.bridgeId}
              onValueChange={(v) => setFilters((f) => ({ ...f, bridgeId: v }))}
            >
              <MenuRadioItem value={ALL}>{t("queue.allBridges")}</MenuRadioItem>
              {bridges.map((b) => (
                <MenuRadioItem key={b.id} value={b.id}>
                  {b.label}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </>
        )}
      </MenuContent>
    </Menu>
  );
}
