// The workspace's issues, as a list grouped by stage (the first view) or as a board by column: two views
// of the same issues, switched by one compact control and kept in the address (`?view=board`). "My sessions"
// (the agent's sessions of the issues the person delegated or owns) is a sub-view of its own
// (`?show=sessions`), opened from the "more" menu. The search runs on the server; who the issue is with,
// the canceled ones and the AND/OR filter of a saved view are applied here, from one menu. A card moved on
// the board shows in its new place at once and stays there if the server agrees; if not, it goes back and a
// toast says so. Keyboard: c new, / search, j/k select, Enter open, Space peek, . commands, Esc close, ? the
// shortcuts.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Issue, IssueFilter, IssuePatch, IssueStage } from "@vanr/contract";
import {
  Button,
  Dialog,
  DialogContent,
  EmptyState,
  Group,
  Input,
  Kbd,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Row,
  Screen,
} from "@vanr/ui";
import { ArrowLeft, Columns3, Ellipsis, History, Keyboard, List, Plus, TerminalSquare } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { AppLink, useGo, useRouteParams, useSearch } from "../../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../../app/screens.tsx";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useRelativeTime } from "../../../i18n/relative-time.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { TaskPeek } from "../projects/TaskPeek.tsx";
import { Board, boardColumnForIssue, type Move } from "./Board.tsx";
import { IssueCommands } from "./Commands.tsx";
import { completeFilter, EMPTY_FILTER, matches } from "./filter.ts";
import { NewIssueDialog, usePrincipal } from "./NewIssue.tsx";
import { sessionOpen, step } from "./rules.ts";
import { type Actors, ISSUES_REFRESH_MS, SEARCH_MAX, useActors, useMyId, useOutcome } from "./shared.tsx";
import { ALL_ISSUES, type Owner, ViewMenu } from "./Views.tsx";

/** The address's part of the screen: the view, and the sub-view open over it. */
const IssuesSearch = z.object({
  view: z.enum(["list", "board"]).catch("list"),
  show: z.enum(["sessions"]).optional().catch(undefined),
});
type IssuesSearchValue = z.infer<typeof IssuesSearch>;
const DEFAULT_SEARCH: IssuesSearchValue = { view: "list" };

/** The list's groups, in reading order: what is moving first, what is finished last and folded. */
const LIST_STAGES = [
  "in_progress",
  "reviewing",
  "todo",
  "done",
  "canceled",
] as const satisfies readonly IssueStage[];
const FOLDED: ReadonlySet<IssueStage> = new Set(["done", "canceled"]);
const newestFirst = (a: Issue, b: Issue) => b.number - a.number;

/** The search waits for the typing to pause before it asks the server. */
const SEARCH_PAUSE_MS = 250;

export function IssuesScreen() {
  const { workspaceId } = useRouteParams("issues");
  return <IssuesView key={workspaceId} workspaceId={workspaceId} />;
}

function useSettled(value: string, ms: number): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

function keeps(owner: Owner, issue: Issue, me: string): boolean {
  switch (owner) {
    case "agents":
      return issue.delegate !== null;
    case "people":
      return issue.assignee !== null && issue.delegate === null;
    case "mine":
      return issue.assignee?.type === "person" && issue.assignee.id === me;
    case "unassigned":
      return issue.assignee === null && issue.delegate === null;
    default:
      return true;
  }
}

const SHORTCUTS = ["c", "/", "j / k", "Enter", "Space", ".", "Esc", "?"] as const;
const SHORTCUT_NAME = {
  c: "new",
  "/": "search",
  "j / k": "select",
  Enter: "open",
  Space: "peek",
  ".": "commands",
  Esc: "close",
  "?": "help",
} as const;

/** A key typed in a field is the field's, never a shortcut. */
const typing = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || target.closest("input, textarea, select, [role='combobox']") !== null);

function IssuesView({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("work");
  const shell = useMessages("shell");
  const common = useMessages("common");
  const me = useMyId();
  const actors = useActors(workspaceId);
  const outcome = useOutcome();
  const [text, setText] = useState("");
  const q = useSettled(text.trim(), SEARCH_PAUSE_MS);
  const address = useSearch(IssuesSearch, DEFAULT_SEARCH);
  const view = address.view;
  const showsSessions = address.show === "sessions";
  const [filter, setFilter] = useState<IssueFilter>(EMPTY_FILTER);
  // The saved view lives with its filter, here: the menu goes away on "My sessions" and comes back.
  const [viewId, setViewId] = useState(ALL_ISSUES);
  // The folded groups of the list (done, canceled) the person opened.
  const [unfolded, setUnfolded] = useState<ReadonlySet<IssueStage>>(new Set());
  const principal = usePrincipal(workspaceId);
  const [selected, setSelected] = useState<string | null>(null);
  const [peek, setPeek] = useState(false);
  const [help, setHelp] = useState(false);
  const [commanding, setCommanding] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const go = useGo();
  const [owner, setOwner] = useState<Owner>("all");
  const [showCanceled, setShowCanceled] = useState(false);
  const [creating, setCreating] = useState(false);
  // Moves the server has not answered yet, drawn over what it last said.
  const [moves, setMoves] = useState<ReadonlyMap<string, Move>>(new Map());
  useDocumentTitle(shell("route.issues"));
  const keys = useRef<{
    ids: string[];
    selected: string | null;
    current: Issue | null;
    peek: boolean;
    busy: boolean;
  }>({ ids: [], selected: null, current: null, peek: false, busy: false });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const live = keys.current;
      if (event.key === "?") {
        if (typing(event.target)) return;
        event.preventDefault();
        setHelp(true);
        return;
      }
      if (live.busy || typing(event.target)) return;
      // Enter on a button or link and Space on a button already do their own thing.
      const on = (what: string) => event.target instanceof Element && event.target.closest(what) !== null;
      switch (event.key) {
        case "c":
          event.preventDefault();
          setCreating(true);
          return;
        case "/":
          event.preventDefault();
          search.current?.focus();
          return;
        case "j":
        case "k":
          event.preventDefault();
          setSelected(step(live.ids, live.selected, event.key === "j" ? 1 : -1));
          return;
        case "Enter":
          if (live.current === null || on("button, a")) return;
          event.preventDefault();
          void go("issue", { workspaceId, issueSeq: String(live.current.number) });
          return;
        case " ":
          if (live.current === null || on("button")) return;
          event.preventDefault();
          setPeek((open) => !open);
          return;
        case ".":
          if (live.current === null) return;
          event.preventDefault();
          setCommanding(true);
          return;
        case "Escape":
          if (live.peek) setPeek(false);
          else setSelected(null);
          return;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [go, workspaceId]);
  // The selection carries the focus (and the scroll) along, unless the focus is already on the card (its grip
  // or peek button): taking it from the grip would drop a card being moved from the keyboard.
  useEffect(() => {
    if (selected === null) return;
    if (document.activeElement?.closest(`[data-issue="${selected}"]`)) return;
    // A board card holds its link; a list row is the link.
    const link = document.querySelector<HTMLElement>(
      `[data-issue="${selected}"] a, a[data-issue="${selected}"]`,
    );
    link?.focus({ preventScroll: true });
    link?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const issues = useApiQuery(
    "listIssues",
    { workspaceId, ...(q !== "" && { query: { q } }) },
    { refetchInterval: ISSUES_REFRESH_MS, placeholderData: (previous) => previous },
  );
  const columns = useApiQuery("listIssueColumns", { workspaceId });
  const fields = useApiQuery("listIssueFields", { workspaceId });
  const selectedIssue = useMemo(
    () => (issues.data ?? []).find((issue) => issue.id === selected) ?? null,
    [issues.data, selected],
  );
  const commandProjectId = commanding ? (selectedIssue?.projectId ?? null) : null;
  const commandProjectStatuses = useApiQuery(
    "listProjectStatuses",
    { workspaceId, projectId: commandProjectId ?? "" },
    { enabled: commandProjectId !== null },
  );
  const patchOne = useApiMutation("updateIssue", {
    invalidates: () => [{ method: "listIssues", args: { workspaceId } }],
    onError: (error) => outcome.failed(error),
  });
  // On the hook, not on each call: a second move before the first one answers would drop the first one's callbacks.
  const update = useApiMutation("updateIssue", {
    invalidates: () => [{ method: "listIssues", args: { workspaceId } }],
    onSettled: (_issue, _error, variables) =>
      setMoves((current) => {
        const drawn = current.get(variables.issueId);
        // A later move of the same card is still on its way: it keeps its own place.
        if (
          drawn?.columnId !== variables.body.columnId ||
          drawn?.boardPosition !== variables.body.boardPosition
        ) {
          return current;
        }
        const next = new Map(current);
        next.delete(variables.issueId);
        return next;
      }),
    onError: (error, variables) => {
      const number = issues.data?.find((each) => each.id === variables.issueId)?.number ?? 0;
      outcome.failed(error, t("board.moveFailed", { number }));
    },
  });

  const placed = useMemo(
    () =>
      (issues.data ?? []).map((issue) => {
        const move = moves.get(issue.id);
        return move === undefined ? issue : { ...issue, ...move };
      }),
    [issues.data, moves],
  );

  // The screen's name, for assistive tech, in every state: the shell names the place, so it shows no title.
  const heading = <h1 className="vr-visually-hidden">{shell("route.issues")}</h1>;
  if (issues.isPending || columns.isPending)
    return (
      <>
        {heading}
        <ScreenLoading />
      </>
    );
  const failed = [issues, columns].find((query) => query.isError && query.data === undefined);
  if (failed !== undefined) {
    return (
      <>
        {heading}
        <ScreenError
          title={t("tracker.failed")}
          error={failed.error}
          onRetry={() => void failed.refetch()}
          namespace="work"
        />
      </>
    );
  }
  const allColumns = (columns.data ?? []).filter((column) => (column.projectId ?? null) === null);
  const stageOf = new Map(allColumns.map((column) => [column.id, column.stage]));
  const stage = (issue: Issue): IssueStage => stageOf.get(issue.columnId) ?? issue.status;
  const shownColumns = allColumns.filter((column) => showCanceled || column.stage !== "canceled");
  const active = completeFilter(filter);
  const shown = placed.filter(
    (issue) =>
      (showCanceled || stage(issue) !== "canceled") && keeps(owner, issue, me) && matches(issue, active),
  );
  // The list's groups, each newest first; a folded one shows none of its issues until it is opened.
  const groups = LIST_STAGES.map((each) => ({
    stage: each,
    issues: shown.filter((issue) => stage(issue) === each).sort(newestFirst),
    folded: FOLDED.has(each) && !unfolded.has(each),
  })).filter((group) => group.issues.length > 0);
  // The keyboard's order is the reading one: column by column on the board, group by group in the list.
  const order = showsSessions
    ? []
    : view === "board"
      ? shownColumns.flatMap((column) =>
          shown
            .filter((issue) => boardColumnForIssue(shownColumns, issue)?.id === column.id)
            .sort((a, b) => a.boardPosition - b.boardPosition || b.number - a.number),
        )
      : groups.flatMap((group) => (group.folded ? [] : group.issues));
  const current = placed.find((issue) => issue.id === selected) ?? null;
  keys.current = {
    ids: order.map((issue) => issue.id),
    selected,
    current: showsSessions ? null : current,
    peek,
    busy: creating || help || commanding,
  };
  const nothingYet = placed.length === 0 && q === "";

  const move = (issue: Issue, to: Move) => {
    if (to.columnId === issue.columnId && to.boardPosition === issue.boardPosition) return;
    // Never move a project-scoped issue into a workspace-global column or vice versa.
    const targetColumn = allColumns.find((column) => column.id === to.columnId);
    if (targetColumn !== undefined && (targetColumn.projectId ?? null) !== (issue.projectId ?? null)) return;
    if ((issue.projectId ?? null) !== null && targetColumn === undefined) return;
    setMoves((current) => new Map(current).set(issue.id, to));
    update.mutate({ workspaceId, issueId: issue.id, body: to });
  };
  const patch = (issue: Issue, body: IssuePatch) => {
    if (body.columnId !== undefined) {
      const issueProjectId = issue.projectId ?? null;
      const pool = issueProjectId === null ? allColumns : (commandProjectStatuses.data ?? []);
      const allowed = pool.some(
        (column) => column.id === body.columnId && (column.projectId ?? null) === issueProjectId,
      );
      if (!allowed) return;
    }
    patchOne.mutate({ workspaceId, issueId: issue.id, body });
  };
  const show = (next: { view?: "list" | "board"; show?: "sessions" }) =>
    void go(
      "issues",
      { workspaceId },
      { search: { view: (next.view ?? view) === "board" ? "board" : undefined, show: next.show } },
    );
  const fold = (each: IssueStage, open: boolean) =>
    setUnfolded((current) => {
      const next = new Set(current);
      if (open) next.add(each);
      else next.delete(each);
      return next;
    });

  const add = (
    <Button variant="primary" icon={<Plus size={16} />} onClick={() => setCreating(true)}>
      {t("tracker.new")}
    </Button>
  );
  const peeking = peek && current !== null && !showsSessions;

  return (
    <Screen
      width={view === "board" && !showsSessions ? "full" : peeking ? "wide" : "default"}
      className="work"
    >
      {heading}
      {showsSessions ? (
        <MySessions workspaceId={workspaceId} actors={actors} onBack={() => show({})} />
      ) : (
        <>
          <div className="work-bar">
            {!nothingYet && (
              <Input
                ref={search}
                type="search"
                className="work-bar__search"
                aria-label={t("tracker.search")}
                value={text}
                maxLength={SEARCH_MAX}
                placeholder={t("tracker.searchHint")}
                onChange={(event) => setText(event.target.value)}
              />
            )}
            <div className="work-bar__end">
              {!nothingYet && (
                <ViewMenu
                  workspaceId={workspaceId}
                  viewId={viewId}
                  onView={setViewId}
                  filter={filter}
                  onFilter={setFilter}
                  owner={owner}
                  onOwner={setOwner}
                  showCanceled={showCanceled}
                  onShowCanceled={setShowCanceled}
                  ctx={{ fields: fields.data ?? [], columns: allColumns, actors }}
                />
              )}
              <Menu>
                <MenuTrigger asChild>
                  <Button variant="ghost" icon={<Ellipsis size={16} />} aria-label={t("tracker.more")} />
                </MenuTrigger>
                <MenuContent align="end">
                  {!nothingYet && (
                    <MenuItem
                      icon={view === "board" ? <List size={16} /> : <Columns3 size={16} />}
                      onSelect={() => show({ view: view === "board" ? "list" : "board" })}
                    >
                      {view === "board" ? t("tracker.viewAsList") : t("tracker.viewAsBoard")}
                    </MenuItem>
                  )}
                  <MenuItem icon={<History size={16} />} onSelect={() => show({ show: "sessions" })}>
                    {t("tracker.view.sessions")}
                  </MenuItem>
                  <MenuItem
                    icon={<TerminalSquare size={16} />}
                    shortcut="."
                    disabled={current === null}
                    onSelect={() => setCommanding(true)}
                  >
                    {current === null
                      ? t("commands.button")
                      : t("commands.title", { number: current.number })}
                  </MenuItem>
                  <MenuItem icon={<Keyboard size={16} />} shortcut="?" onSelect={() => setHelp(true)}>
                    {t("shortcuts.title")}
                  </MenuItem>
                </MenuContent>
              </Menu>
              {add}
            </div>
          </div>
          {nothingYet ? (
            <EmptyState title={t("tracker.empty.title")} description={t("tracker.empty.body")} />
          ) : (
            <div className={peeking ? "work-split is-peeking" : "work-split"}>
              <div className="work-split__main">
                {view === "board" ? (
                  <Board
                    workspaceId={workspaceId}
                    columns={shownColumns}
                    issues={shown}
                    actors={actors}
                    selected={selected}
                    onSelect={setSelected}
                    onPeek={(issue) => {
                      setSelected(issue.id);
                      setPeek(true);
                    }}
                    onMove={move}
                  />
                ) : shown.length === 0 ? (
                  <EmptyState title={t("tracker.none.title")} description={t("tracker.none.body")} />
                ) : (
                  groups.map((group) => (
                    <Group
                      key={group.stage}
                      label={
                        group.stage === "done"
                          ? t("list.done")
                          : group.stage === "canceled"
                            ? t("list.canceled")
                            : t(`stage.${group.stage}`)
                      }
                      list
                    >
                      {group.folded ? (
                        <Row
                          kind="property"
                          title={t("list.unfold", { count: group.issues.length })}
                          trailing="chevron"
                          onClick={() => fold(group.stage, true)}
                        />
                      ) : (
                        <>
                          {group.issues.map((issue) => (
                            <IssueRow
                              key={issue.id}
                              workspaceId={workspaceId}
                              issue={issue}
                              actors={actors}
                              selected={selected === issue.id}
                              onSelect={() => setSelected(issue.id)}
                            />
                          ))}
                          {FOLDED.has(group.stage) && (
                            <Row
                              kind="property"
                              title={t("list.fold")}
                              onClick={() => fold(group.stage, false)}
                            />
                          )}
                        </>
                      )}
                    </Group>
                  ))
                )}
              </div>
              {peeking && (
                <TaskPeek
                  workspaceId={workspaceId}
                  issueSeq={current.number}
                  onClose={() => setPeek(false)}
                />
              )}
            </div>
          )}
        </>
      )}
      {creating && (
        <NewIssueDialog
          workspaceId={workspaceId}
          columns={allColumns}
          actors={actors}
          onClose={() => setCreating(false)}
        />
      )}
      {commanding && current !== null && (
        <IssueCommands
          issue={current}
          link={`${location.origin}/workspace/${workspaceId}/issues/${current.number}`}
          columns={
            (current.projectId ?? null) === null
              ? allColumns
              : (commandProjectStatuses.data ?? []).filter(
                  (column) => (column.projectId ?? null) === (current.projectId ?? null),
                )
          }
          actors={actors}
          principal={principal}
          onPatch={(body) => patch(current, body)}
          onOpen={() => void go("issue", { workspaceId, issueSeq: String(current.number) })}
          onPeek={() => setPeek(true)}
          onClose={() => setCommanding(false)}
        />
      )}
      {help && (
        <Dialog open onOpenChange={(next) => !next && setHelp(false)}>
          <DialogContent title={t("shortcuts.title")} closeLabel={common("action.close")}>
            <dl className="work-shortcuts">
              {SHORTCUTS.map((key) => (
                <div key={key}>
                  <dt>
                    <Kbd>{key === "Space" ? t("shortcuts.space") : key}</Kbd>
                  </dt>
                  <dd>{t(`shortcuts.${SHORTCUT_NAME[key]}`)}</dd>
                </div>
              ))}
            </dl>
          </DialogContent>
        </Dialog>
      )}
    </Screen>
  );
}

/** One issue of the list: its number and title, who it is with, and a quiet due date or priority. */
function IssueRow({
  workspaceId,
  issue,
  actors,
  selected,
  onSelect,
}: {
  workspaceId: string;
  issue: Issue;
  actors: Actors;
  selected: boolean;
  onSelect: () => void;
}) {
  const t = useMessages("work");
  const { locale } = useLocale();
  const agent = issue.delegate === null ? null : actors.name(issue.delegate);
  const working = issue.session !== null ? sessionOpen(issue.session.state) : issue.work?.state === "working";
  const withWhom = [
    issue.assignee === null ? null : actors.name(issue.assignee),
    agent === null ? null : working ? t("list.agentWorking", { agent }) : agent,
  ].filter((each) => each !== null);
  // A due date is a calendar day: read in the person's own day, never shifted by their time zone.
  const due =
    issue.dueDate === null
      ? null
      : new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(
          new Date(`${issue.dueDate.slice(0, 10)}T12:00:00`),
        );
  return (
    <Row
      title={
        <>
          <span className="work-row__number">#{issue.number}</span> {issue.title}
        </>
      }
      detail={withWhom.length === 0 ? t("nobody") : withWhom.join(" · ")}
      // Always a value, even an empty one, so the details line up down the group.
      value={
        due !== null
          ? t("list.due", { date: due })
          : issue.priority === "none"
            ? ""
            : t(`priority.${issue.priority}`)
      }
      className={selected ? "work-row is-selected" : "work-row"}
      link={
        <AppLink
          route="issue"
          params={{ workspaceId, issueSeq: String(issue.number) }}
          data-issue={issue.id}
          onFocus={onSelect}
        />
      }
    />
  );
}

/** "My sessions": the open ones on top, the ended ones after, each a row that opens its issue. */
function MySessions({
  workspaceId,
  actors,
  onBack,
}: {
  workspaceId: string;
  actors: Actors;
  onBack: () => void;
}) {
  const t = useMessages("work");
  const ago = useRelativeTime();
  const sessions = useApiQuery(
    "listMyIssueSessions",
    { workspaceId },
    { refetchInterval: ISSUES_REFRESH_MS },
  );
  const back = (
    <Button variant="ghost" size="sm" icon={<ArrowLeft size={16} />} className="work-back" onClick={onBack}>
      {t("views.all")}
    </Button>
  );
  if (sessions.isPending) return <PartLoading />;
  if (sessions.isError && sessions.data === undefined)
    return (
      <>
        {back}
        <PartError
          title={t("sessions.failed")}
          error={sessions.error}
          onRetry={() => void sessions.refetch()}
        />
      </>
    );
  if (sessions.data.length === 0)
    return (
      <>
        {back}
        <EmptyState title={t("sessions.empty.title")} description={t("sessions.empty.body")} />
      </>
    );
  const groups = [
    ["open", sessions.data.filter((session) => sessionOpen(session.state))],
    ["ended", sessions.data.filter((session) => !sessionOpen(session.state))],
  ] as const;
  return (
    <>
      {back}
      {groups.map(([key, list]) =>
        list.length === 0 ? null : (
          <Group key={key} label={t(`sessions.${key}`)}>
            {list.map((session) => (
              <Row
                key={session.id}
                title={
                  <>
                    <span className="work-row__number">#{session.issueNumber}</span> {session.issueTitle}
                  </>
                }
                detail={`${actors.name({ type: "agent", id: session.agentId })} · ${t(
                  `session.state.${session.state}`,
                )}`}
                value={ago(session.lastActivityAt)}
                link={
                  <AppLink route="issue" params={{ workspaceId, issueSeq: String(session.issueNumber) }} />
                }
              />
            ))}
          </Group>
        ),
      )}
    </>
  );
}
