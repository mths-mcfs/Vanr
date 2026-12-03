// The workspace's issues, as a board by column (the first view), as a list, or as "My sessions" (the
// agents' sessions of the issues the person delegated or owns). The search runs on the server; who the issue
// is with, the canceled ones and the AND/OR filter of a saved view are applied here. A card moved on the board
// shows in its new place at once and stays there if the server agrees; if not, it goes back and a toast says
// so. Keyboard: c new, / search, j/k select, Enter open, Space peek, . commands, Esc close, ? the shortcuts.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Issue, IssueColumn, IssueFilter, IssuePatch } from "@vanr/contract";
import {
  Button,
  Chip,
  Dialog,
  DialogContent,
  EmptyState,
  Field,
  Input,
  Kbd,
  StatusBadge,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@vanr/ui";
import { Keyboard, Plus, TerminalSquare } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { AppLink, useGo, useRouteParams } from "../../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useRelativeTime } from "../../../i18n/relative-time.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { Board, type Move } from "./Board.tsx";
import { IssueCommands } from "./Commands.tsx";
import { completeFilter, EMPTY_FILTER, matches } from "./filter.ts";
import { IssueDetail } from "./Issue.tsx";
import { NewIssueDialog } from "./NewIssue.tsx";
import { SESSION_STATUS, sessionOpen, step } from "./rules.ts";
import {
  type Actors,
  CriteriaMark,
  ISSUES_REFRESH_MS,
  PriorityMark,
  SEARCH_MAX,
  StageDot,
  useActors,
  useColumnName,
  useMyId,
  useOutcome,
} from "./shared.tsx";
import { ALL_ISSUES, ViewBar } from "./Views.tsx";

const OWNERS = ["all", "agents", "people", "mine", "unassigned"] as const;
type Owner = (typeof OWNERS)[number];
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
  const [view, setView] = useState<"board" | "list" | "sessions">("board");
  const [filter, setFilter] = useState<IssueFilter>(EMPTY_FILTER);
  // The saved view lives with its filter, here: the bar goes away on "My sessions" and comes back.
  const [viewId, setViewId] = useState(ALL_ISSUES);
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
    const link = document.querySelector<HTMLElement>(`[data-issue="${selected}"] a`);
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

  if (issues.isPending || columns.isPending) return <ScreenLoading />;
  const failed = [issues, columns].find((query) => query.isError && query.data === undefined);
  if (failed !== undefined) {
    return (
      <ScreenError
        title={t("tracker.failed")}
        error={failed.error}
        onRetry={() => void failed.refetch()}
        namespace="work"
      />
    );
  }
  const allColumns = columns.data ?? [];
  const stageOf = new Map(allColumns.map((column) => [column.id, column.stage]));
  const shownColumns = allColumns.filter((column) => showCanceled || column.stage !== "canceled");
  const active = completeFilter(filter);
  const shown = placed.filter(
    (issue) =>
      (showCanceled || stageOf.get(issue.columnId) !== "canceled") &&
      keeps(owner, issue, me) &&
      matches(issue, active),
  );
  // The keyboard's order is the reading one: column by column on the board, top to bottom.
  const order =
    view === "board"
      ? shownColumns.flatMap((column) =>
          shown
            .filter((issue) => issue.columnId === column.id)
            .sort((a, b) => a.boardPosition - b.boardPosition || b.number - a.number),
        )
      : view === "list"
        ? [...shown].sort((a, b) => b.number - a.number)
        : [];
  const current = placed.find((issue) => issue.id === selected) ?? null;
  keys.current = {
    ids: order.map((issue) => issue.id),
    selected,
    current,
    peek,
    busy: creating || help || commanding,
  };
  const nothingYet = placed.length === 0 && q === "";

  const move = (issue: Issue, to: Move) => {
    if (to.columnId === issue.columnId && to.boardPosition === issue.boardPosition) return;
    setMoves((current) => new Map(current).set(issue.id, to));
    update.mutate({ workspaceId, issueId: issue.id, body: to });
  };

  const add = (
    <Button variant="primary" icon={<Plus size={16} />} onClick={() => setCreating(true)}>
      {t("tracker.new")}
    </Button>
  );

  const patch = (issue: Issue, body: IssuePatch) => patchOne.mutate({ workspaceId, issueId: issue.id, body });

  return (
    <div className="page page--wide work">
      <header className="work__head">
        <div>
          <h1 className="page__title">{shell("route.issues")}</h1>
          {!nothingYet && <p className="page__muted">{t("tracker.count", { count: placed.length })}</p>}
        </div>
        <div className="work-actions">
          <Button
            variant="ghost"
            icon={<Keyboard size={16} />}
            aria-label={t("shortcuts.title")}
            onClick={() => setHelp(true)}
          />
          {add}
        </div>
      </header>
      {nothingYet ? (
        <EmptyState
          className="page__narrow"
          title={t("tracker.empty.title")}
          description={t("tracker.empty.body")}
          action={add}
        />
      ) : (
        <Tabs
          value={view}
          onValueChange={(value) => setView(value === "list" || value === "sessions" ? value : "board")}
        >
          <div className="work__tools">
            <Field label={t("tracker.search")} className="work__search">
              <Input
                ref={search}
                type="search"
                value={text}
                maxLength={SEARCH_MAX}
                placeholder={t("tracker.searchHint")}
                onChange={(event) => setText(event.target.value)}
              />
            </Field>
            <TabsList aria-label={t("tracker.views")}>
              <TabsTrigger value="board">{t("tracker.view.board")}</TabsTrigger>
              <TabsTrigger value="list">{t("tracker.view.list")}</TabsTrigger>
              <TabsTrigger value="sessions">{t("tracker.view.sessions")}</TabsTrigger>
            </TabsList>
          </div>
          {view !== "sessions" && (
            <div className="work__filters">
              <fieldset className="work__chips">
                <legend className="vr-visually-hidden">{t("tracker.owner")}</legend>
                {OWNERS.map((each) => (
                  <Chip key={each} selected={owner === each} onSelectedChange={() => setOwner(each)}>
                    {t(`tracker.owner.${each}`)}
                  </Chip>
                ))}
              </fieldset>
              <ViewBar
                workspaceId={workspaceId}
                viewId={viewId}
                onView={setViewId}
                filter={filter}
                onFilter={setFilter}
                ctx={{ fields: fields.data ?? [], columns: allColumns, actors }}
              />
              {/* Always in the bar (disabled with nothing selected), so selecting a card doesn't push the
                  board down under the pointer. */}
              <Button
                variant="secondary"
                icon={<TerminalSquare size={16} />}
                disabled={current === null}
                onClick={() => setCommanding(true)}
              >
                {t("commands.button")}
              </Button>
              <Switch
                label={t("tracker.showCanceled")}
                checked={showCanceled}
                onCheckedChange={setShowCanceled}
              />
            </div>
          )}
          <div className={peek && current !== null ? "work-split is-peeking" : "work-split"}>
            <div className="work-split__main">
              <TabsContent value="board">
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
              </TabsContent>
              <TabsContent value="list">
                {shown.length === 0 ? (
                  <EmptyState title={t("tracker.none.title")} description={t("tracker.none.body")} />
                ) : (
                  <IssueTable
                    workspaceId={workspaceId}
                    issues={shown}
                    columns={allColumns}
                    actors={actors}
                    selected={selected}
                    onSelect={setSelected}
                  />
                )}
              </TabsContent>
              <TabsContent value="sessions">
                <MySessions workspaceId={workspaceId} actors={actors} />
              </TabsContent>
            </div>
            {peek && current !== null && view !== "sessions" && (
              <aside className="work-peek" aria-label={t("peek.label")}>
                <Peek workspaceId={workspaceId} number={current.number} onClose={() => setPeek(false)} />
              </aside>
            )}
          </div>
        </Tabs>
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
          columns={allColumns}
          actors={actors}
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
    </div>
  );
}

/** The issue in the board's peek, read fresh by its number. */
function Peek({
  workspaceId,
  number,
  onClose,
}: {
  workspaceId: string;
  number: number;
  onClose: () => void;
}) {
  const t = useMessages("work");
  const issue = useApiQuery("getIssueBySeq", { workspaceId, issueSeq: String(number) });
  if (issue.isPending) return <PartLoading />;
  if (issue.isError && issue.data === undefined)
    return <PartError title={t("issue.failed")} error={issue.error} onRetry={() => void issue.refetch()} />;
  // Keyed by the issue: switching the peek to another one starts its editors afresh.
  return (
    <IssueDetail key={issue.data.id} workspaceId={workspaceId} issue={issue.data} peek onClose={onClose} />
  );
}

/** "My sessions": the open ones on top, the ended ones after. */
function MySessions({ workspaceId, actors }: { workspaceId: string; actors: Actors }) {
  const t = useMessages("work");
  const ago = useRelativeTime();
  const sessions = useApiQuery(
    "listMyIssueSessions",
    { workspaceId },
    { refetchInterval: ISSUES_REFRESH_MS },
  );
  if (sessions.isPending) return <PartLoading />;
  if (sessions.isError && sessions.data === undefined)
    return (
      <PartError
        title={t("sessions.failed")}
        error={sessions.error}
        onRetry={() => void sessions.refetch()}
      />
    );
  if (sessions.data.length === 0)
    return <EmptyState title={t("sessions.empty.title")} description={t("sessions.empty.body")} />;
  const groups = [
    ["open", sessions.data.filter((session) => sessionOpen(session.state))],
    ["ended", sessions.data.filter((session) => !sessionOpen(session.state))],
  ] as const;
  return (
    <div className="work-sessions">
      {groups.map(([key, list]) =>
        list.length === 0 ? null : (
          <section key={key} aria-label={t(`sessions.${key}`)}>
            <h2 className="page__heading">{t(`sessions.${key}`)}</h2>
            <ul className="work-sessions__list">
              {list.map((session) => (
                <li key={session.id}>
                  <AppLink
                    className="work-table__title"
                    route="issue"
                    params={{ workspaceId, issueSeq: String(session.issueNumber) }}
                  >
                    <span className="work-issue__number">#{session.issueNumber}</span> {session.issueTitle}
                  </AppLink>
                  <StatusBadge
                    status={SESSION_STATUS[session.state]}
                    label={t(`session.state.${session.state}`)}
                  />
                  <span className="page__muted">{actors.name({ type: "agent", id: session.agentId })}</span>
                  <span className="page__muted">{ago(session.lastActivityAt)}</span>
                </li>
              ))}
            </ul>
          </section>
        ),
      )}
    </div>
  );
}

function IssueTable({
  workspaceId,
  issues,
  columns,
  actors,
  selected,
  onSelect,
}: {
  workspaceId: string;
  issues: Issue[];
  columns: IssueColumn[];
  actors: Actors;
  selected: string | null;
  onSelect: (issueId: string) => void;
}) {
  const t = useMessages("work");
  const columnName = useColumnName();
  const byId = new Map(columns.map((column) => [column.id, column]));
  const sorted = [...issues].sort((a, b) => b.number - a.number);
  return (
    <div className="work-table">
      <table aria-label={t("tracker.list.label")}>
        <thead>
          <tr>
            <th scope="col">{t("tracker.list.number")}</th>
            <th scope="col">{t("tracker.list.title")}</th>
            <th scope="col">{t("tracker.list.stage")}</th>
            <th scope="col">{t("tracker.list.assignee")}</th>
            <th scope="col">{t("tracker.list.delegate")}</th>
            <th scope="col">{t("tracker.list.priority")}</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map((issue) => {
            const column = byId.get(issue.columnId);
            return (
              <tr
                key={issue.id}
                data-issue={issue.id}
                aria-selected={selected === issue.id}
                onFocus={() => onSelect(issue.id)}
              >
                <td className="work-table__number">#{issue.number}</td>
                <td>
                  <AppLink
                    className="work-table__title"
                    route="issue"
                    params={{ workspaceId, issueSeq: String(issue.number) }}
                  >
                    {issue.title}
                  </AppLink>
                  <span className="work-table__marks">
                    <CriteriaMark criteria={issue.criteria} />
                    {issue.work?.state === "working" && (
                      <StatusBadge status="running" label={t("tracker.agentWorking")} />
                    )}
                  </span>
                </td>
                <td>
                  <span className="work-table__stage">
                    <StageDot stage={issue.status} />
                    {column === undefined ? t(`stage.${issue.status}`) : columnName(column)}
                  </span>
                </td>
                <td>{issue.assignee === null ? t("nobody") : actors.name(issue.assignee)}</td>
                <td>{issue.delegate === null ? t("issue.noAgent") : actors.name(issue.delegate)}</td>
                <td>
                  <span className="work-table__priority">
                    <PriorityMark priority={issue.priority} />
                    {t(`priority.${issue.priority}`)}
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
