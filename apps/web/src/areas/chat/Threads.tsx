// Every thread of the workspace this person can read, newest activity first, in groups by day. One
// compact control picks which threads (all, at work, assignments, closed, archived) and narrows them to
// what waits on the person or what they started; the choice lives in the address, so it can be shared
// and the browser's back undoes it. A search finds a thread by its title or first message.
// The list follows no channel live: it is read again when the screen comes back and once a minute.
import { useInfiniteQuery } from "@tanstack/react-query";
import { queryKey, shouldRetry, useVanrClient } from "@vanr/client/react";
import type { ThreadInfo } from "@vanr/contract";
import {
  Button,
  Group,
  Icon,
  Input,
  Menu,
  MenuContent,
  MenuItem,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
  Row,
  Screen,
} from "@vanr/ui";
import { Check, ChevronDown } from "lucide-react";
import { useEffect, useState } from "react";
import { z } from "zod";
import { AppLink, useGo, useRouteParams, useSearch } from "../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle, useErrorMessage } from "../../app/screens.tsx";
import { useLocale, useMessages } from "../../i18n/react.tsx";
import { useClock } from "../../platform/clock.tsx";
import { useDirectory } from "../control/cards.ts";

export const VIEWS = ["all", "working", "assignments", "closed", "archived"] as const;
type View = (typeof VIEWS)[number];

/** Threads per page, as the server sends them. */
const PAGE = 30;
/** The longest search the server takes. */
export const SEARCH_MAX = 200;
/** The search waits this long after the last key. */
export const SEARCH_WAIT_MS = 250;
/** The list is read again this often while it is open. */
const REFRESH_MS = 60_000;

/** Which threads, from the address: `?view=closed&needsMe=1&mine=1`. */
const ListSearch = z.object({
  view: z.enum(VIEWS).optional(),
  needsMe: z.literal("1").optional(),
  mine: z.literal("1").optional(),
});
type ListSearch = z.infer<typeof ListSearch>;
const NO_SEARCH: ListSearch = {};

function useSettled(value: string, ms: number): string {
  const clock = useClock();
  const [settled, setSettled] = useState(value);
  useEffect(() => clock.setTimer(() => setSettled(value), ms), [value, ms, clock]);
  return settled;
}

const dayKey = (date: Date) => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;

/** The threads in runs of the same day, in the order they came. */
function byDay(threads: readonly ThreadInfo[]): { key: string; date: Date; threads: ThreadInfo[] }[] {
  const days: { key: string; date: Date; threads: ThreadInfo[] }[] = [];
  for (const thread of threads) {
    const date = new Date(thread.lastTouchedAt);
    const key = dayKey(date);
    const last = days.at(-1);
    if (last?.key === key) last.threads.push(thread);
    else days.push({ key, date, threads: [thread] });
  }
  return days;
}

/** "Today", "Yesterday", or the date: "Monday, December 7", with the year when it isn't this one. */
function useDayLabel(): (date: Date) => string {
  const t = useMessages("chat");
  const { locale } = useLocale();
  const now = new Date(useClock().now());
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  return (date) => {
    if (dayKey(date) === dayKey(now)) return t("threads.today");
    if (dayKey(date) === dayKey(yesterday)) return t("threads.yesterday");
    return new Intl.DateTimeFormat(locale, {
      weekday: "long",
      day: "numeric",
      month: "long",
      ...(date.getFullYear() !== now.getFullYear() && { year: "numeric" }),
    }).format(date);
  };
}

function ThreadRow({ thread, view }: { thread: ThreadInfo; view: View }) {
  const t = useMessages("chat");
  const { locale } = useLocale();
  const { workspaceId } = useRouteParams("threads");
  const directory = useDirectory(workspaceId);
  const nameOf = (actor: ThreadInfo["opener"]) =>
    actor.type === "agent" ? directory.agentName(actor.id) : directory.personName(actor.id);
  const where =
    thread.venue === "channel"
      ? `#${thread.channelName}`
      : t("threads.dmWith", { name: nameOf(thread.opener) });
  const last = thread.lastMessage;
  // A closed thread among the open ones says so; in its own view it goes without saying.
  const state = thread.state !== "open" && view === "all" ? t(`thread.state.${thread.state}`) : null;
  return (
    <Row
      title={thread.title !== "" ? thread.title : thread.openingText}
      detail={last === null ? where : t("threads.detail", { where, name: nameOf(last.author) })}
      value={
        thread.actionNeeded ? (
          t("threads.waitsOnYou")
        ) : state !== null ? (
          state
        ) : (
          <time dateTime={thread.lastTouchedAt}>
            {new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(
              new Date(thread.lastTouchedAt),
            )}
          </time>
        )
      }
      valueTone={thread.actionNeeded ? "decision" : "muted"}
      // A thread an agent is working in is lit, as in the sidebar.
      trailing={
        thread.working ? (
          <span className="chat-threads__working">
            <span className="vr-visually-hidden">{t("threads.working")}</span>
          </span>
        ) : undefined
      }
      link={<AppLink route="thread" params={{ workspaceId, threadId: thread.id }} />}
    />
  );
}

/** The one control over which threads show: a view, and two narrowings that go with all but one. */
function Which({ search, onChange }: { search: ListSearch; onChange: (next: ListSearch) => void }) {
  const t = useMessages("chat");
  const view = search.view ?? "all";
  const narrows = view !== "assignments";
  const picked = [
    t(`threads.view.${view}`),
    ...(narrows && search.needsMe !== undefined ? [t("threads.needsMe")] : []),
    ...(narrows && search.mine !== undefined ? [t("threads.own")] : []),
  ];
  const toggle = (key: "needsMe" | "mine") =>
    onChange({ ...search, [key]: search[key] === undefined ? "1" : undefined });
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button
          variant="quiet"
          className="chat-threads__which"
          aria-label={t("threads.which", { picked: picked.join(", ") })}
        >
          {picked.join(" · ")}
          <Icon icon={ChevronDown} size="sm" className="chat-threads__chevron" />
        </Button>
      </MenuTrigger>
      <MenuContent align="end">
        <MenuRadioGroup
          value={view}
          onValueChange={(value) => {
            const next = VIEWS.find((each) => each === value) ?? "all";
            onChange({ ...search, view: next === "all" ? undefined : next });
          }}
        >
          {VIEWS.map((each) => (
            <MenuRadioItem key={each} value={each}>
              {t(`threads.view.${each}`)}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        {narrows && (
          <>
            <MenuSeparator />
            {(["needsMe", "mine"] as const).map((key) => (
              <MenuItem
                key={key}
                role="menuitemcheckbox"
                aria-checked={search[key] !== undefined}
                icon={search[key] !== undefined ? <Icon icon={Check} size="sm" /> : undefined}
                onSelect={(event) => {
                  event.preventDefault();
                  toggle(key);
                }}
              >
                {t(key === "needsMe" ? "threads.needsMe" : "threads.own")}
              </MenuItem>
            ))}
          </>
        )}
      </MenuContent>
    </Menu>
  );
}

export function ThreadsScreen() {
  const t = useMessages("chat");
  const shell = useMessages("shell");
  const describe = useErrorMessage("chat");
  const client = useVanrClient();
  const go = useGo();
  const dayLabel = useDayLabel();
  const { workspaceId } = useRouteParams("threads");
  const search = useSearch(ListSearch, NO_SEARCH);
  const view = search.view ?? "all";
  const [typed, setTyped] = useState("");
  const q = useSettled(typed.trim(), SEARCH_WAIT_MS);
  useDocumentTitle(shell("route.threads"));
  const narrows = view !== "assignments";
  const query = {
    tab: view,
    ...(narrows && search.needsMe !== undefined && { actionNeeded: true as const }),
    ...(narrows && search.mine !== undefined && { mine: true as const }),
    ...(q !== "" && { q }),
    limit: PAGE,
  };
  const narrowed = q !== "" || view !== "all" || query.actionNeeded === true || query.mine === true;
  const pages = useInfiniteQuery({
    queryKey: [...queryKey(client, "listThreads", { workspaceId, query }), "pages"],
    queryFn: ({ pageParam, signal }) =>
      client.call(
        "listThreads",
        { workspaceId, query: pageParam === undefined ? query : { ...query, cursor: pageParam } },
        { signal },
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchInterval: REFRESH_MS,
    refetchOnWindowFocus: true,
    retry: shouldRetry,
  });
  const threads = pages.data?.pages.flatMap((page) => page.threads) ?? [];
  // A later page or a refresh that failed keeps the pages already shown, with a note under them.
  const moreFailed = pages.isError && pages.data !== undefined ? pages.error : null;
  const choose = (next: ListSearch) =>
    void go(
      "threads",
      { workspaceId },
      { search: { view: next.view, needsMe: next.needsMe, mine: next.mine } },
    );

  return (
    <Screen className="chat-threads">
      <h1 className="vr-visually-hidden">{shell("route.threads")}</h1>
      <div className="chat-threads__tools">
        <Input
          type="search"
          maxLength={SEARCH_MAX}
          aria-label={t("threads.find")}
          placeholder={t("threads.findHint")}
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
        />
        <Which search={search} onChange={choose} />
      </div>
      {pages.isPending ? (
        <ScreenLoading />
      ) : pages.data === undefined ? (
        <ScreenError
          title={t("threads.failed")}
          error={pages.error}
          onRetry={() => void pages.refetch()}
          namespace="chat"
        />
      ) : threads.length === 0 && !pages.hasNextPage ? (
        // One sentence on the sheet; when something narrowed the list, the way back to all of it.
        <div className="chat-threads__empty">
          <p>
            {q !== ""
              ? t("threads.noMatch", { query: q })
              : narrowed
                ? t("threads.empty")
                : t("threads.emptyHint")}
          </p>
          {narrowed && (
            <Button
              variant="quiet"
              onClick={() => {
                setTyped("");
                choose({});
              }}
            >
              {t("threads.showAll")}
            </Button>
          )}
        </div>
      ) : (
        <>
          {/* A first page emptied by a lost channel still leads to the pages after it. */}
          {threads.length > 0 && (
            <section className="chat-threads__days" aria-label={t("threads.rows")}>
              {byDay(threads).map((day) => (
                <Group key={day.key} label={dayLabel(day.date)} list>
                  {day.threads.map((thread) => (
                    <ThreadRow key={thread.id} thread={thread} view={view} />
                  ))}
                </Group>
              ))}
            </section>
          )}
          {pages.hasNextPage && (
            <div className="chat-threads__more">
              <Button
                variant="quiet"
                loading={pages.isFetchingNextPage}
                onClick={() => void pages.fetchNextPage()}
              >
                {t("threads.next")}
              </Button>
            </div>
          )}
          {moreFailed !== null && (
            <p className="chat-note chat-note--danger" role="alert">
              {t("threads.nextFailed", { error: describe(moreFailed) })}
            </p>
          )}
        </>
      )}
    </Screen>
  );
}
