// The inbox: what reached the person, newest first, one group per day. Each row says what happened,
// where, and when; opening it marks it read and goes to the thing itself. Its menu holds "done" (out of
// the inbox), "keep" (past the retention), "snooze" (hidden until a time) and "remind me" (kept, and
// back on top then). Open requests that wait for an answer are not listed: they have their own place.
// Real time: the notification events refetch the first page and the counts through the client's
// invalidation table; the older pages loaded here are patched from the same events.
import { useApiMutation, useApiQuery, useRealtimeEvent, useVanrClient } from "@vanr/client/react";
import type { AppNotification, NotificationFilter, NotificationKind } from "@vanr/contract";
import {
  AgentSigil,
  Avatar,
  Button,
  Group,
  GroupLabel,
  Icon,
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuTrigger,
  Row,
  Screen,
  Switch,
  Tile,
} from "@vanr/ui";
import {
  Bell,
  CalendarDays,
  CircleDot,
  ListChecks,
  type LucideIcon,
  MessagesSquare,
  MoreHorizontal,
  Repeat,
  Server,
} from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { z } from "zod";
import { AppLink, useGo, useRouteParams, useSearch } from "../../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../../app/screens.tsx";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useClock } from "../../../platform/clock.tsx";
import { useOutcome } from "../settings/shared.tsx";
import { byDay, destinationOf, joinPages, laterOptions, type NoticeDay } from "./notices.ts";

const PAGE = 50;

/** `filter` is "unread" or nothing; an older address (`?filter=fyi`) reads as the whole list. */
const Search = z.object({
  filter: z.string().max(40).optional(),
  open: z.string().min(1).max(200).optional(),
});
const NO_SEARCH: z.infer<typeof Search> = {};

export function InboxScreen() {
  const shell = useMessages("shell");
  const go = useGo();
  const { workspaceId } = useRouteParams("notifications");
  const search = useSearch(Search, NO_SEARCH);
  const filter: NotificationFilter = search.filter === "unread" ? "unread" : "all";
  useDocumentTitle(shell("route.notifications"));
  useOpenFromLink(workspaceId, search.open, filter);

  const setFilter = (next: NotificationFilter) =>
    void go(
      "notifications",
      { workspaceId },
      { search: next === "unread" ? { filter: next } : {}, replace: true },
    );

  return (
    <Screen className="inbox">
      <h1 className="vr-visually-hidden">{shell("route.notifications")}</h1>
      <NoticeList key={filter} workspaceId={workspaceId} filter={filter} setFilter={setFilter} />
    </Screen>
  );
}

/** A link from a push or an email (`?open=<id>`) marks the notice read and goes to its source. */
function useOpenFromLink(workspaceId: string, open: string | undefined, filter: NotificationFilter) {
  const client = useVanrClient();
  const go = useGo();
  const handled = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (open === undefined || handled.current === open) return;
    handled.current = open;
    void client.api
      .markNotificationRead({ workspaceId, notificationId: open, body: { read: true } })
      .then((notice) => {
        const destination = destinationOf(notice, workspaceId);
        if (destination === undefined) throw new Error("no destination");
        return go(destination.route, destination.params);
      })
      // A notice that is gone (or leads nowhere) leaves the person in the inbox.
      .catch(() =>
        go(
          "notifications",
          { workspaceId },
          { search: filter === "unread" ? { filter } : {}, replace: true },
        ),
      );
  }, [client, go, open, workspaceId, filter]);
}

function NoticeList({
  workspaceId,
  filter,
  setFilter,
}: {
  workspaceId: string;
  filter: NotificationFilter;
  setFilter: (next: NotificationFilter) => void;
}) {
  const t = useMessages("inbox");
  const client = useVanrClient();
  const clock = useClock();
  const go = useGo();
  const outcome = useOutcome("inbox");
  const first = useApiQuery("listNotifications", { workspaceId, query: { filter, limit: PAGE } });
  // The pages after the first: loaded on demand, and loaded again from the first page's cursor every
  // time the first page changes, so the list always reads as one moment of the server. A notice that
  // moved across the page boundary is then neither lost nor shown twice.
  // `version` is the first page (its dataUpdatedAt) the range continues: a range is only ever extended
  // while it still continues the first page on screen, and is otherwise loaded again from it.
  const [extra, setExtra] = useState<{
    items: AppNotification[];
    cursor: string | null;
    version: number;
  } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const wanted = useRef(0);
  const ticket = useRef(0);
  /**
   * Loads `count` notices from `from`, after `base`, for the first page `version`: the next page on a
   * click, or the whole older range again (`rebuild`) from that first page's cursor. A later load
   * started meanwhile wins.
   */
  const loadExtra = async (
    version: number,
    from: string | null,
    count: number,
    base: readonly AppNotification[],
    rebuild: boolean,
  ) => {
    const mine = ++ticket.current;
    const items = [...base];
    let cursor = from;
    try {
      while (cursor !== null && items.length - base.length < count) {
        const page = await client.api.listNotifications({
          workspaceId,
          query: { filter, cursor, limit: PAGE },
        });
        if (mine !== ticket.current) return;
        items.push(...page.items);
        cursor = page.items.length === 0 ? null : page.nextCursor;
      }
    } catch (error) {
      if (mine === ticket.current) {
        if (rebuild) {
          // An older range that could not be loaded again no longer fits the first page: drop it,
          // so "Show older" comes back to try again.
          wanted.current = 0;
          setExtra(null);
        } else {
          // A click that failed keeps what is loaded, and the same click can be tried again.
          wanted.current = base.length;
        }
      }
      throw error;
    }
    if (mine === ticket.current) setExtra({ items, cursor, version });
  };

  // An event that arrives while the first page is on its way may be missing from that answer, which
  // was computed before it: the first page is asked for once more when it lands.
  const askAgain = useRef(false);
  const onEvent = () => {
    if (first.isFetching) askAgain.current = true;
  };
  useRealtimeEvent("notification.hidden", onEvent);
  useRealtimeEvent("notification.shown", onEvent);
  const latest = useRef({ first, loadExtra, outcome });
  latest.current = { first, loadExtra, outcome };
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new first page is the trigger; the rest is read fresh.
  useEffect(() => {
    const { first: page, loadExtra: load, outcome: say } = latest.current;
    if (page.isFetching || page.data === undefined) return;
    if (askAgain.current) {
      askAgain.current = false;
      void page.refetch();
      return;
    }
    if (wanted.current > 0) {
      load(page.dataUpdatedAt, page.data.nextCursor, wanted.current, [], true).catch(say.failed);
    }
  }, [first.dataUpdatedAt, first.isFetching]);

  const readAll = useApiMutation("markNotificationAllRead", {
    invalidates: () => [
      { method: "listNotifications" as const, args: { workspaceId } },
      { method: "listNotificationCounts" as const, args: { workspaceId } },
    ],
  });

  if (first.isPending) return <ScreenLoading />;
  if (first.isError) {
    return (
      <ScreenError
        title={t("failed")}
        error={first.error}
        onRetry={() => void first.refetch()}
        namespace="inbox"
      />
    );
  }

  // An open request waits for an answer in the decision queue, which lists it already.
  const items = joinPages(first.data.items, extra?.items ?? []).filter((notice) => !notice.waiting);
  const cursor = extra === null ? first.data.nextCursor : extra.cursor;

  const loadMore = async () => {
    if (cursor === null) return;
    wanted.current = (extra?.items.length ?? 0) + PAGE;
    setLoadingMore(true);
    try {
      // The next page only while the range continues the first page on screen; otherwise (the first
      // page changed and its range is being loaded again, or none is loaded) the whole range, one
      // page longer, from the first page's own cursor. Either load supersedes one still running.
      if (extra !== null && extra.version === first.dataUpdatedAt) {
        await loadExtra(extra.version, cursor, PAGE, extra.items, false);
      } else {
        await loadExtra(first.dataUpdatedAt, first.data.nextCursor, wanted.current, [], true);
      }
    } catch (error) {
      outcome.failed(error);
    } finally {
      setLoadingMore(false);
    }
  };

  const tools = (
    <div className="inbox__tools">
      <Switch
        label={t("onlyUnread")}
        labelPosition="start"
        checked={filter === "unread"}
        onCheckedChange={(on) => setFilter(on ? "unread" : "all")}
      />
      <Menu>
        <MenuTrigger asChild>
          <Button
            size="sm"
            variant="ghost"
            icon={<Icon icon={MoreHorizontal} size="sm" />}
            aria-label={t("more")}
            loading={readAll.isPending}
          />
        </MenuTrigger>
        <MenuContent align="end">
          <MenuItem
            disabled={first.data.counts.unread === 0}
            onSelect={() =>
              readAll.mutate(
                { workspaceId, body: { filter } },
                {
                  onSuccess: (result) =>
                    outcome.done(t(result.ids.length === 0 ? "readAllNone" : "readAllDone")),
                  onError: outcome.failed,
                },
              )
            }
          >
            {t("readAll")}
          </MenuItem>
          <MenuItem onSelect={() => void go("notificationSettings", { workspaceId })}>
            {t("preferences")}
          </MenuItem>
        </MenuContent>
      </Menu>
    </div>
  );

  const sections = byDay(items, clock.now());
  return (
    <>
      {sections.length === 0 ? (
        <>
          <div className="inbox__head">{tools}</div>
          <p className="inbox__empty">{filter === "unread" ? t("empty.unread") : t("empty.all")}</p>
        </>
      ) : (
        sections.map((section, index) => (
          <DayGroup
            key={section.key}
            day={section.day}
            notices={section.notices}
            workspaceId={workspaceId}
            tools={index === 0 ? tools : undefined}
          />
        ))
      )}
      {cursor !== null && (
        <div className="inbox__older">
          <Button variant="quiet" loading={loadingMore} onClick={() => void loadMore()}>
            {t("loadMore")}
          </Button>
        </div>
      )}
    </>
  );
}

/** "Today", "Yesterday", then the date: "Monday, December 7", with the year when it is not this one. */
function useDayLabel() {
  const t = useMessages("inbox");
  const { locale } = useLocale();
  const clock = useClock();
  return (day: NoticeDay) => {
    if (day.day !== "date") return t(`day.${day.day}`);
    const sameYear = new Date(day.start).getFullYear() === new Date(clock.now()).getFullYear();
    const text = new Intl.DateTimeFormat(locale, {
      weekday: "long",
      day: "numeric",
      month: "long",
      ...(sameYear ? {} : { year: "numeric" }),
    }).format(new Date(day.start));
    return text.charAt(0).toLocaleUpperCase(locale) + text.slice(1);
  };
}

function DayGroup({
  day,
  notices,
  workspaceId,
  tools,
}: {
  day: NoticeDay;
  notices: readonly AppNotification[];
  workspaceId: string;
  /** The list's own controls, on the first label's line. */
  tools?: ReactNode;
}) {
  const labelId = useId();
  const labelOf = useDayLabel();
  const label = <GroupLabel id={labelId}>{labelOf(day)}</GroupLabel>;
  return (
    <>
      {tools === undefined ? (
        label
      ) : (
        <div className="inbox__head">
          {label}
          {tools}
        </div>
      )}
      {/* Each line holds the row and its menu, so the group is a list written by hand. */}
      <Group list={false} role="list" aria-labelledby={labelId}>
        {notices.map((notice) => (
          <NoticeRow key={notice.id} notice={notice} workspaceId={workspaceId} />
        ))}
      </Group>
    </>
  );
}

/** Names of who did it: people from the workspace, the agent from the team. */
function useActorNames(workspaceId: string) {
  const people = useApiQuery("getPeople", { workspaceId });
  const agents = useApiQuery("listAgents", { workspaceId });
  return (actor: AppNotification["actors"][number]) =>
    actor.type === "agent"
      ? agents.data?.find((agent) => agent.id === actor.id)?.name
      : people.data?.find((person) => person.userId === actor.id)?.name;
}

/** The glyph of a notice no one in particular sent: a routine, a runner, an event. */
const KIND_ICON: Partial<Record<NotificationKind, LucideIcon>> = {
  routine_alert: Repeat,
  routine_report: Repeat,
  runner_connected: Server,
  calendar_change: CalendarDays,
  calendar_proposal: CalendarDays,
  debate_synthesis: MessagesSquare,
  debate_turn: MessagesSquare,
  issue_discussion: CircleDot,
  issue_ownership: CircleDot,
  issue_progress: CircleDot,
  assignment_finished: ListChecks,
  assignment_stopped: ListChecks,
};

/** Kinds whose sentence already names the place (`{label}`), so the detail says something else. */
const LABEL_IN_SENTENCE: ReadonlySet<NotificationKind> = new Set(["calendar_change", "calendar_proposal"]);

function NoticeRow({ notice, workspaceId }: { notice: AppNotification; workspaceId: string }) {
  const t = useMessages("inbox");
  const { locale } = useLocale();
  const nameOf = useActorNames(workspaceId);
  const read = useApiMutation("markNotificationRead", {
    invalidates: () => [
      { method: "listNotifications" as const, args: { workspaceId } },
      { method: "listNotificationCounts" as const, args: { workspaceId } },
    ],
  });

  const actor = notice.actors[0];
  const names = notice.actors.map(nameOf).filter((name): name is string => name !== undefined);
  const who =
    names.length === 0
      ? t("someone")
      : names.length > 2
        ? t("whoMany", { name: names[0] ?? "", count: names.length - 1 })
        : new Intl.ListFormat(locale, { type: "conjunction" }).format(names);
  const sentence = t(`kind.${notice.kind}`, {
    who,
    count: notice.count,
    label: notice.source.label ?? "",
    emojis: (notice.latest.emojis ?? []).join(" "),
  });
  const where =
    (LABEL_IN_SENTENCE.has(notice.kind) ? undefined : notice.source.label) ??
    notice.latest.title ??
    notice.latest.quote ??
    notice.latest.text;
  const unread = notice.readAt === null;
  const markRead = () => {
    if (unread) read.mutate({ workspaceId, notificationId: notice.id, body: { read: true } });
  };

  const leading =
    actor?.type === "agent" ? (
      <Tile size="sm">
        <AgentSigil agentId={actor.id} name="" aria-hidden="true" />
      </Tile>
    ) : actor !== undefined ? (
      <Avatar name={names[0] ?? who} size="lg" aria-hidden="true" />
    ) : (
      <Tile size="sm" tone="ink" icon={KIND_ICON[notice.kind] ?? Bell} />
    );
  const title = (
    <>
      {unread && <span className="vr-visually-hidden">{`${t("unreadMark")} `}</span>}
      {sentence}
    </>
  );
  const value = (
    <time dateTime={notice.updatedAt}>
      {new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(
        new Date(notice.updatedAt),
      )}
    </time>
  );
  const mark = <span className="inbox__mark">{unread && <span className="inbox__dot" />}</span>;
  const destination = destinationOf(notice, workspaceId);

  return (
    // biome-ignore lint/a11y/useSemanticElements: a Row inside a list Group renders its own <li>, so the line that also holds the menu is a listitem by role.
    <div role="listitem" className="inbox__item" data-unread={unread || undefined}>
      {destination === undefined ? (
        <Row
          leading={leading}
          title={title}
          detail={where}
          value={value}
          trailing={mark}
          onClick={markRead}
        />
      ) : (
        <Row
          leading={leading}
          title={title}
          detail={where}
          value={value}
          trailing={mark}
          link={<AppLink route={destination.route} params={destination.params} onClick={markRead} />}
        />
      )}
      <NoticeMenu notice={notice} workspaceId={workspaceId} />
    </div>
  );
}

function NoticeMenu({ notice, workspaceId }: { notice: AppNotification; workspaceId: string }) {
  const t = useMessages("inbox");
  const { locale } = useLocale();
  const clock = useClock();
  const outcome = useOutcome("inbox");
  const invalidates = () => [
    { method: "listNotifications" as const, args: { workspaceId } },
    { method: "listNotificationCounts" as const, args: { workspaceId } },
  ];
  const complete = useApiMutation("completeNotification", { invalidates });
  const save = useApiMutation("saveNotification", { invalidates });
  const snooze = useApiMutation("snoozeNotification", { invalidates });
  const remind = useApiMutation("remindNotification", { invalidates });
  const ids = { workspaceId, notificationId: notice.id };
  const busy = complete.isPending || save.isPending || snooze.isPending || remind.isPending;
  const time = (iso: string) =>
    new Intl.DateTimeFormat(locale, { weekday: "short", hour: "2-digit", minute: "2-digit" }).format(
      new Date(iso),
    );
  const later = laterOptions(clock.now());

  return (
    <Menu>
      <MenuTrigger asChild>
        <Button
          size="sm"
          variant="ghost"
          className="inbox__item-menu"
          icon={<Icon icon={MoreHorizontal} size="sm" />}
          aria-label={t("noticeMenu")}
          loading={busy}
        />
      </MenuTrigger>
      <MenuContent align="end">
        <MenuItem
          onSelect={() => complete.mutate({ ...ids, body: { done: true } }, { onError: outcome.failed })}
        >
          {t("done")}
        </MenuItem>
        <MenuItem
          onSelect={() =>
            save.mutate(
              { ...ids, body: { saved: notice.savedAt === null } },
              {
                onSuccess: (next) => outcome.done(t(next.savedAt === null ? "unsavedDone" : "savedDone")),
                onError: outcome.failed,
              },
            )
          }
        >
          {t(notice.savedAt === null ? "save" : "unsave")}
        </MenuItem>
        <MenuSeparator />
        <MenuLabel>{t("snooze")}</MenuLabel>
        {later.map((option) => (
          <MenuItem
            key={option.key}
            onSelect={() =>
              snooze.mutate(
                { ...ids, body: { until: option.at.toISOString() } },
                {
                  onSuccess: () => outcome.done(t("snoozedDone", { time: time(option.at.toISOString()) })),
                  onError: outcome.failed,
                },
              )
            }
          >
            {t(`snoozeFor.${option.key}`)}
          </MenuItem>
        ))}
        <MenuSeparator />
        <MenuLabel>
          {notice.remindAt === null ? t("remind") : t("remindAt", { time: time(notice.remindAt) })}
        </MenuLabel>
        {later.map((option) => (
          <MenuItem
            key={option.key}
            onSelect={() =>
              remind.mutate({ ...ids, body: { at: option.at.toISOString() } }, { onError: outcome.failed })
            }
          >
            {t(`remindFor.${option.key}`)}
          </MenuItem>
        ))}
        {notice.remindAt !== null && (
          <MenuItem
            onSelect={() => remind.mutate({ ...ids, body: { at: null } }, { onError: outcome.failed })}
          >
            {t("remindClear")}
          </MenuItem>
        )}
      </MenuContent>
    </Menu>
  );
}
