// The start of a workspace: who works here, then what the month's budget, the person's decisions and the
// running agents come to, the requests only this person can settle, and what the agents did lately. A
// workspace that is still just its creator also gets the first steps.
import { useIsMutating, useQueryClient } from "@tanstack/react-query";
import { isApiError } from "@vanr/client";
import { prefixKey, useApiQuery, useRealtime, useVanrClient } from "@vanr/client/react";
import {
  type Agent,
  type Approval,
  can,
  type RunStatus,
  type WorkingRun,
  type WorkspaceOverview,
} from "@vanr/contract";
import { AgentSigil, StatusBadge, Surface, type WorkStatus } from "@vanr/ui";
import {
  type ComponentProps,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AppLink, useRouteParams } from "../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../app/screens.tsx";
import { agentsAtWork } from "../../frame/at-work.ts";
import { useFrameLayout } from "../../frame/hooks.ts";
import { useLocale, useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { onChannelLost, useChannelSubscription } from "../../realtime/react.tsx";
import { useSession } from "../../session/react.tsx";
import { ApprovalCard, useDirectory, useMe } from "../control/cards.ts";
import { SectionError, SectionLoading } from "./settings/shared.tsx";

/** How many requests show before the rest is a link to the approvals page. */
const APPROVALS_SHOWN = 5;
const RUNS_SHOWN = 8;
/** A run in a channel this browser does not follow announces itself to no one here: it is asked for. */
const RUNS_REFRESH_MS = 15_000;

const RUN_STATUS: Record<RunStatus, WorkStatus> = {
  queued: "running",
  running: "running",
  paused_for_approval: "awaiting-approval",
  paused_for_input: "awaiting-reply",
  done: "done",
  failed: "failed",
  canceled: "paused",
};

export function HomeScreen() {
  const t = useMessages("shell");
  const { locale } = useLocale();
  const { workspaceId } = useRouteParams("home");
  const { me } = useSession();
  const overview = useApiQuery("getOverview", { workspaceId });
  const agents = useApiQuery("listAgents", { workspaceId });
  const runs = useApiQuery("listActiveRuns", { workspaceId });
  const workspace = me?.workspaces.find((candidate) => candidate.id === workspaceId);
  useDocumentTitle(t("route.home"));

  if (overview.isPending || agents.isPending || runs.isPending) return <ScreenLoading />;
  if (overview.isError) return <ScreenError error={overview.error} onRetry={() => void overview.refetch()} />;
  if (agents.isError) return <ScreenError error={agents.error} onRetry={() => void agents.refetch()} />;
  if (runs.isError) return <ScreenError error={runs.error} onRetry={() => void runs.refetch()} />;

  const working = agentsAtWork(agents.data, runs.data);
  const names = new Intl.ListFormat(locale, { type: "conjunction" }).format(
    working.map((agent) => agent.name),
  );
  const { people, agents: agentCount, myApprovalQueue } = overview.data;
  const justStarted = people <= 1 || agentCount === 0;

  return (
    <div className="page home">
      <div className="home__head">
        <h1 className="page__title">{workspace?.name}</h1>
        <p className="page__lead">
          {t("home.census", {
            people: t("home.people", { count: people }),
            agents: t("home.agents", { count: agentCount }),
          })}{" "}
          {working.length === 0 ? t("home.idle") : t("home.working", { count: working.length, names })}
          {myApprovalQueue > 0 && <> {t("home.approvals", { count: myApprovalQueue })}</>}
        </p>
      </div>
      <StatusCards workspaceId={workspaceId} overview={overview.data} runs={runs.data} working={working} />
      {justStarted && (
        <section className="page__section" aria-labelledby="home-start">
          <h2 className="page__heading" id="home-start">
            {t("home.start.title")}
          </h2>
          <ul className="home__steps">
            <li>
              <AppLink className="app-link" route="agentNew" params={{ workspaceId }}>
                {t("home.start.agent")}
              </AppLink>
              <span>{t("home.start.agentWhy")}</span>
            </li>
            <li>
              <AppLink className="app-link" route="settings" params={{ workspaceId, section: "members" }}>
                {t("home.start.invite")}
              </AppLink>
              <span>{t("home.start.inviteWhy")}</span>
            </li>
          </ul>
        </section>
      )}
      {/* Without agents the first steps say what to do: only what is left of archived ones shows. */}
      <WaitingApprovals key={workspaceId} workspaceId={workspaceId} hideEmpty={agentCount === 0} />
      <RecentActivity key={`runs ${workspaceId}`} workspaceId={workspaceId} hideEmpty={agentCount === 0} />
    </div>
  );
}

function StatusCards({
  workspaceId,
  overview,
  runs,
  working,
}: {
  workspaceId: string;
  overview: WorkspaceOverview;
  runs: readonly WorkingRun[];
  working: readonly Agent[];
}) {
  const t = useMessages("shell");
  const { locale } = useLocale();
  const { role } = useMe(workspaceId);
  const number = new Intl.NumberFormat(locale);
  const { budgetSpentPct, myApprovalQueue } = overview;
  return (
    <ul className="home__cards" aria-label={t("home.cards")}>
      {can(role, "view_usage") && budgetSpentPct !== null && (
        <StatusCard
          label={t("home.budget.label")}
          value={t("home.budget.value", { percent: number.format(Math.round(budgetSpentPct)) })}
          unit={t("home.budget.unit")}
        >
          <span className="home__meter" aria-hidden="true">
            <span style={{ inlineSize: `${Math.min(100, Math.max(0, budgetSpentPct))}%` }} />
          </span>
          <AppLink className="app-link" route="settings" params={{ workspaceId, section: "usage" }}>
            {t("home.budget.link")}
          </AppLink>
        </StatusCard>
      )}
      <StatusCard
        label={t("home.decisions.label")}
        value={number.format(myApprovalQueue)}
        unit={t("home.decisions.unit", { count: myApprovalQueue })}
        decision={myApprovalQueue > 0}
      >
        {myApprovalQueue === 0 ? (
          <span>{t("home.decisions.none")}</span>
        ) : (
          <AppLink className="app-link" route="approvals" params={{ workspaceId }}>
            {t("home.decisions.link")}
          </AppLink>
        )}
      </StatusCard>
      <StatusCard
        label={t("home.runs.label")}
        value={number.format(runs.length)}
        unit={t("home.runs.unit", { count: runs.length })}
      >
        {working.length === 0 ? (
          <span>{t("home.runs.none")}</span>
        ) : (
          <span className="home__faces" aria-hidden="true">
            {working.slice(0, 6).map((agent) => (
              <AgentSigil key={agent.id} agentId={agent.id} name="" size="sm" working />
            ))}
          </span>
        )}
      </StatusCard>
    </ul>
  );
}

function StatusCard({
  label,
  value,
  unit,
  decision = false,
  children,
}: {
  label: string;
  value: string;
  unit: string;
  /** Something here waits for the person to decide. */
  decision?: boolean;
  children: ReactNode;
}) {
  return (
    <Surface as="li" className="home__card">
      <p className="home__card-label">
        {label}
        {decision && <span className="side__decision" aria-hidden="true" />}
      </p>
      <p className="home__card-value">
        <strong>{value}</strong> <span>{unit}</span>
      </p>
      <div className="home__card-foot">{children}</div>
    </Surface>
  );
}

/**
 * The cards after a new read of what is pending: each one on the page keeps its place, decided or not, and the
 * requests that run out first fill what is left of the five still to decide.
 */
function nextCards(cards: readonly Approval[], pending: readonly Approval[]): readonly Approval[] {
  // The list also answers requests this person may only read.
  const mine = pending.filter((approval) => approval.decidable);
  const kept = cards
    .map((card) => pending.find((approval) => approval.id === card.id) ?? card)
    .filter((card) => card.decidable);
  const others = mine
    .filter((approval) => !kept.includes(approval))
    .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));
  const undecided = mine.length - others.length;
  return [...kept, ...others.slice(0, Math.max(0, APPROVALS_SHOWN - undecided))];
}

/**
 * One request of the list. Once it is no longer pending it is read by itself and its card stays mounted: it says
 * how it went, offers Undo, and keeps the next request from sliding under the pointer.
 */
function HomeApproval({
  approval,
  settled,
  onGone,
  onChange,
  ...card
}: ComponentProps<typeof ApprovalCard> & {
  /** It left the pending requests: `approval` is how it was then. */
  settled: boolean;
  onGone: (approvalId: string) => void;
  onChange: () => void;
}) {
  const { id, channelId } = approval;
  const realtime = useRealtime();
  // Asked for only when something changes it: until then the list has it.
  const { data, error, refetch } = useApiQuery(
    "getApproval",
    { workspaceId: card.workspaceId, approvalId: id },
    { initialData: approval, staleTime: Number.POSITIVE_INFINITY },
  );
  const current = settled && data !== undefined ? data : approval;
  const unread = settled && current.status === "pending";
  useEffect(() => {
    if (unread) void refetch({ cancelRefetch: false });
  }, [unread, refetch]);
  // What a decided request says goes with the right to read it.
  const refused = settled && isApiError(error) && (error.status === 403 || error.status === 404);
  const [revoked, setRevoked] = useState(false);
  useEffect(() => {
    if (!settled || realtime === null) return;
    return onChannelLost(realtime, (lost) => lost === channelId && setRevoked(true));
  }, [settled, realtime, channelId]);
  // Out of sight at once, but a decision still on its way is answered to the card: it goes after that.
  const gone = refused || revoked;
  const deciding =
    useIsMutating({
      predicate: ({ state }) => {
        const sent = state.variables as { workspaceId?: unknown; approvalId?: unknown } | undefined;
        return sent?.workspaceId === card.workspaceId && sent?.approvalId === id;
      },
    }) > 0;
  useEffect(() => {
    if (gone && !deciding) onGone(id);
  }, [gone, deciding, id, onGone]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the status changing is what may take the focus away.
  useEffect(onChange, [current.status]);
  return (
    <li hidden={gone}>
      {/* Not being decidable closes the card's dialogs, which open outside of it. */}
      <ApprovalCard {...card} approval={gone ? { ...current, decidable: false } : current} />
    </li>
  );
}

/** The requests this person decides. One decided while the page is open stays until they leave. */
function WaitingApprovals({ workspaceId, hideEmpty }: { workspaceId: string; hideEmpty: boolean }) {
  const t = useMessages("shell");
  const me = useMe(workspaceId);
  const directory = useDirectory(workspaceId);
  const approvals = useApiQuery("listApprovals", { workspaceId, query: { status: "pending" } });
  const channels = useApiQuery("listChannels", { workspaceId });
  const readable = useMemo(
    () => new Set((channels.data ?? []).map((channel) => channel.id)),
    [channels.data],
  );
  const [read, setRead] = useState<readonly Approval[]>([]);
  const [shown, setShown] = useState<readonly Approval[]>([]);
  if (approvals.data !== undefined && approvals.data !== read) {
    setRead(approvals.data);
    setShown(nextCards(shown, approvals.data));
  }
  const drop = useCallback((id: string) => setShown((cards) => cards.filter((card) => card.id !== id)), []);
  const more = read.filter((approval) => approval.decidable && !shown.includes(approval)).length;

  // A decided request's card loses the button that was pressed: the focus goes to the list's heading.
  const heading = useRef<HTMLHeadingElement>(null);
  const focused = useRef<Element | null>(null);
  const keepFocus = useCallback(() => {
    if (focused.current?.isConnected === false && document.activeElement === document.body)
      heading.current?.focus({ preventScroll: true });
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the list changing is what may take the focus away.
  useEffect(keepFocus, [shown]);

  if (hideEmpty && !approvals.isError && shown.length === 0) return null;

  return (
    <section
      className="page__section"
      aria-labelledby="home-approvals"
      onFocus={(event) => {
        focused.current = event.target;
      }}
    >
      <div className="home__section-head">
        <h2 className="page__heading" id="home-approvals" tabIndex={-1} ref={heading}>
          {t("home.approvals.title")}
        </h2>
        {more > 0 && (
          <AppLink className="app-link" route="approvals" params={{ workspaceId }}>
            {t("home.approvals.more", { count: more })}
          </AppLink>
        )}
      </div>
      {approvals.isPending ? (
        <SectionLoading />
      ) : approvals.isError ? (
        <SectionError
          title={t("home.approvals.failed")}
          error={approvals.error}
          onRetry={() => void approvals.refetch()}
        />
      ) : shown.length === 0 ? (
        <p className="page__muted">{t("home.approvals.none")}</p>
      ) : (
        <ul className="home__approvals" aria-labelledby="home-approvals">
          {shown.map((approval) => (
            <HomeApproval
              key={approval.id}
              workspaceId={workspaceId}
              approval={approval}
              settled={!read.includes(approval)}
              onGone={drop}
              onChange={keepFocus}
              me={me}
              directory={directory}
              readableChannels={readable}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

/** The server only tells who follows a channel that they lost it. */
function FollowedChannel({ channelId }: { channelId: string }) {
  useChannelSubscription(channelId);
  return null;
}

const UNSYNCED = {
  followed: [] as readonly string[],
  /** The runs that show as soon as `followed` is subscribed to. */
  ready: [] as readonly string[],
  shown: [] as readonly string[],
  error: null as unknown,
  /** Some run could not be let in: the next read of the runs tries again. */
  again: false,
};

/**
 * Which delegated runs may show. They have no channel, only the question someone asked in one, and any private
 * channel may be it: a new run shows once every private channel is followed, so losing its own is always told.
 */
function useDelegatedRuns(
  workspaceId: string,
  { data: runs, dataUpdatedAt, refetch }: ReturnType<typeof useApiQuery<"listRuns">>,
) {
  const client = useVanrClient();
  const queryClient = useQueryClient();
  const realtime = useRealtime();
  const [sync, setSync] = useState({ attempt: 0, ...UNSYNCED });
  const { attempt, ready } = sync;
  const waiting = (runs ?? [])
    .flatMap((run) => (run.channelId === null && !sync.shown.includes(run.id) ? run.id : []))
    .sort()
    .join(" ");
  useEffect(() => {
    if (waiting === "") return;
    const request = new AbortController();
    const settle = (change: (now: typeof UNSYNCED) => Partial<typeof UNSYNCED>) => {
      if (!request.signal.aborted)
        setSync((now) => (now.attempt === attempt ? { ...now, ...change(now) } : now));
    };
    const read = async () => {
      // Requests of their own: the shared query joins one already on its way, maybe older than the run.
      const channels = await client.call("listChannels", { workspaceId }, request);
      const joined = channels.flatMap((channel) => (channel.visibility === "private" ? channel.id : []));
      // A channel lost before that read is not in it, and nothing tells: the run has to be readable after it.
      const args = { workspaceId, query: { limit: RUNS_SHOWN } };
      const readable = (await client.call("listRuns", args, request)).map((run) => run.id);
      const ready = waiting.split(" ").filter((id) => readable.includes(id));
      const again = ready.join(" ") !== waiting;
      // One already followed stays so: letting go of it would miss that it was lost just now.
      settle((now) => ({ followed: [...new Set([...now.followed, ...joined])], ready, error: null, again }));
      if (again) void refetch();
    };
    read().catch((error: unknown) => settle(() => ({ error, again: true })));
    return () => request.abort();
  }, [workspaceId, client, waiting, attempt, refetch]);
  // The followers' own effects run before this one: their channels are subscribed to before the runs show.
  useEffect(() => {
    setSync((now) => (now.ready === ready ? { ...now, shown: [...now.shown, ...ready] } : now));
  }, [ready]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: each new read of the runs is what tries again.
  useEffect(() => {
    setSync((now) => (now.again ? { ...now, attempt: now.attempt + 1, again: false } : now));
  }, [dataUpdatedAt]);
  useEffect(() => {
    if (realtime === null) return;
    return onChannelLost(realtime, () => {
      setSync((now) => ({ ...UNSYNCED, attempt: now.attempt + 1 }));
      void queryClient.resetQueries({
        queryKey: prefixKey(client, { method: "listRuns", args: { workspaceId } }),
      });
    });
  }, [realtime, queryClient, client, workspaceId]);
  const retry = () => setSync((now) => ({ ...now, attempt: now.attempt + 1, error: null, again: false }));
  return { ...sync, retry };
}

/** The latest runs of the conversations the person reads, each one opening beside the page. */
function RecentActivity({ workspaceId, hideEmpty }: { workspaceId: string; hideEmpty: boolean }) {
  const t = useMessages("shell");
  const agentWords = useMessages("agents");
  const { openRunPanel } = useFrameLayout();
  const directory = useDirectory(workspaceId);
  const ago = useRelativeTime();
  const runs = useApiQuery(
    "listRuns",
    { workspaceId, query: { limit: RUNS_SHOWN } },
    // What a run was asked for is what someone wrote in its channel: none of it outlives the page.
    { refetchInterval: RUNS_REFRESH_MS, gcTime: 0 },
  );
  const delegated = useDelegatedRuns(workspaceId, runs);
  const rows = runs.data?.filter((run) => run.channelId !== null || delegated.shown.includes(run.id));
  const held = rows?.length === 0 && runs.data?.length !== 0;
  const followed = new Set([
    ...delegated.followed,
    ...(runs.data ?? []).flatMap((run) => run.channelId ?? []),
  ]);

  if (hideEmpty && !runs.isError && (runs.data ?? []).length === 0) return null;
  return (
    <section className="page__section" aria-labelledby="home-activity">
      <h2 className="page__heading" id="home-activity">
        {t("home.activity.title")}
      </h2>
      {[...followed].map((channelId) => (
        <FollowedChannel key={channelId} channelId={channelId} />
      ))}
      {held && delegated.error !== null ? (
        <SectionError title={t("home.activity.failed")} error={delegated.error} onRetry={delegated.retry} />
      ) : runs.isPending || held ? (
        <SectionLoading />
      ) : runs.isError ? (
        <SectionError
          title={t("home.activity.failed")}
          error={runs.error}
          onRetry={() => void runs.refetch()}
        />
      ) : rows === undefined || rows.length === 0 ? (
        <p className="page__muted">{t("home.activity.none")}</p>
      ) : (
        <ul className="home__activity" aria-labelledby="home-activity">
          {rows.map((run) => (
            <li key={run.id}>
              <button type="button" className="home__run" onClick={() => openRunPanel(run.id)}>
                <AgentSigil agentId={run.agentId} name="" aria-hidden="true" size="sm" />
                <span className="home__run-text">
                  <strong>{directory.agentName(run.agentId)}</strong>{" "}
                  {run.what === "" ? agentWords("activity.noTitle") : run.what}
                </span>
                <StatusBadge status={RUN_STATUS[run.status]} label={agentWords(`run.${run.status}`)} />
                <time dateTime={run.createdAt}>{ago(run.createdAt)}</time>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
