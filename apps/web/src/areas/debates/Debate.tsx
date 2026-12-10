// One debate's page. It opens with the debate itself (its tile, the question, where it stands and its
// state, then its goal, where it came from, its deadline, its style, what it spent and, for who steers it,
// conclude, try again or cancel), then the outcome when there is one, the positions round by round, the
// person's turn, the people's vote, what was said and who sits at the table with their roles. Two
// sub-views have their own address: `?view=graph` draws the debate as a flow and `?view=blind` is the
// blind read; the page stays mounted behind them. A debate the person can't see (a channel they don't read) is one that isn't here, and its
// cached read goes with the page.
import { useQueryClient } from "@tanstack/react-query";
import { isApiError } from "@vanr/client";
import { prefixKey, useApiQuery, useVanrClient } from "@vanr/client/react";
import { can, type DebateDetail } from "@vanr/contract";
import {
  Button,
  ConfirmDialog,
  EmptyState,
  Group,
  GroupActions,
  IdentityRow,
  MenuItem,
  Meter,
  Row,
  Screen,
} from "@vanr/ui";
import { lazy, type ReactNode, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { AppLink, useGo, useRouteParams, useSearch } from "../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { BlindRead, Outcome } from "./Outcome.tsx";
import { Positions } from "./Positions.tsx";
import { BackLink, DebateTile, MoreMenu, TextRow, useRoundLabel, useStateOf } from "./parts.tsx";
import { PeopleVote, TableGroup } from "./Roles.tsx";
import {
  type Directory,
  debateKeys,
  isFinished,
  stalledBy,
  startedBy,
  useDebateOutcome,
  useDirectory,
  useLatchedMutation,
  useMe,
  useMoney,
  useSeesSpend,
} from "./shared.tsx";
import { Composer, Talk } from "./Talk.tsx";

const DebateGraph = lazy(() => import("./DebateGraph.tsx"));

const PageSearch = z.object({ view: z.enum(["graph", "blind"]).optional() });
const NO_SEARCH: z.infer<typeof PageSearch> = {};

export function DebateScreen() {
  const { workspaceId, debateId } = useRouteParams("debate");
  return <DebateView key={`${workspaceId}/${debateId}`} workspaceId={workspaceId} debateId={debateId} />;
}

const isGone = (error: unknown) => isApiError(error) && (error.status === 404 || error.status === 403);

function DebateView({ workspaceId, debateId }: { workspaceId: string; debateId: string }) {
  const t = useMessages("debates");
  const shell = useMessages("shell");
  const debate = useApiQuery(
    "getDebate",
    { workspaceId, debateId },
    { retry: (count, error) => !isGone(error) && count < 2 },
  );
  const directory = useDirectory(workspaceId);
  // Lost once (403/404), the debate stays lost until a read succeeds after that: a later failure of
  // another kind (a 503 on reconnect) must not bring back what was read before.
  const lostSince = useRef<number | null>(null);
  if (debate.isError && isGone(debate.error)) lostSince.current ??= debate.errorUpdatedAt;
  if (lostSince.current !== null && debate.dataUpdatedAt > lostSince.current) lostSince.current = null;
  const gone = lostSince.current !== null;
  useDocumentTitle(gone ? shell("route.debate") : (debate.data?.title ?? shell("route.debate")));

  // What was read before the debate left the person's sight never shows again, here or on the way back.
  const queries = useQueryClient();
  const client = useVanrClient();
  const goneNow = useRef(gone);
  goneNow.current = gone;
  useEffect(() => {
    if (!gone) return;
    // The blind pair it held goes at once: it is text from a debate the person no longer sees.
    queries.removeQueries({
      queryKey: prefixKey(client, { method: "reviewDebate", args: { workspaceId, debateId } }),
    });
    void queries.invalidateQueries({
      queryKey: prefixKey(client, { method: "listDebates", args: { workspaceId } }),
    });
  }, [client, debateId, gone, queries, workspaceId]);
  useEffect(
    () => () => {
      if (goneNow.current)
        for (const method of ["getDebate", "reviewDebate"] as const)
          queries.removeQueries({ queryKey: prefixKey(client, { method, args: { workspaceId, debateId } }) });
    },
    [client, debateId, queries, workspaceId],
  );

  if (gone) {
    return (
      <Screen className="debates">
        <h1 className="vr-visually-hidden">{shell("route.debate")}</h1>
        <EmptyState
          title={t("page.missing.title")}
          description={t("page.missing.body")}
          action={
            <AppLink className="app-link" route="debates" params={{ workspaceId }}>
              {t("page.back")}
            </AppLink>
          }
        />
      </Screen>
    );
  }
  if (debate.isPending)
    return (
      <>
        <h1 className="vr-visually-hidden">{shell("route.debate")}</h1>
        <ScreenLoading />
      </>
    );
  if (debate.isError && debate.data === undefined) {
    return (
      <>
        <h1 className="vr-visually-hidden">{shell("route.debate")}</h1>
        <ScreenError
          title={t("page.failed")}
          error={debate.error}
          onRetry={() => void debate.refetch()}
          namespace="debates"
        />
      </>
    );
  }
  return <DebatePage workspaceId={workspaceId} debate={debate.data} directory={directory} />;
}

function DebatePage({
  workspaceId,
  debate,
  directory,
}: {
  workspaceId: string;
  debate: DebateDetail;
  directory: Directory;
}) {
  const me = useMe(workspaceId);
  const go = useGo();
  const { view } = useSearch(PageSearch, NO_SEARCH);
  const params = { workspaceId, debateId: debate.id };
  // The server's rule for steering: who opened, asked for or leads it, or who sets the workspace up.
  const steers = startedBy(debate, me.id) || can(me.role, "configure");
  const talk = debate.posts.filter((post) => post.kind !== "synthesis");
  const debateId = debate.id;
  const jumpToPost = useCallback(
    (postId: string) => {
      void go("debate", { workspaceId, debateId }, { search: {} }).then(() =>
        requestAnimationFrame(() =>
          document.getElementById(`debate-post-${postId}`)?.scrollIntoView?.({ block: "center" }),
        ),
      );
    },
    [go, workspaceId, debateId],
  );

  // A sub-view sits in front of the page, which stays mounted and hidden behind it, so an unsent turn,
  // vote or comment is still there on the way back.
  const sub =
    view === "graph" ? (
      <Screen width="full" className="debates debate-page">
        <h1 className="vr-visually-hidden">{debate.title}</h1>
        <BackLink route="debate" params={params}>
          {debate.title}
        </BackLink>
        <Suspense fallback={<ScreenLoading />}>
          <DebateGraph debate={debate} directory={directory} onJumpToPost={jumpToPost} />
        </Suspense>
      </Screen>
    ) : view === "blind" && debate.status === "done" && debate.synthesis !== null ? (
      <Screen width="narrow" className="debates debate-page">
        <h1 className="vr-visually-hidden">{debate.title}</h1>
        <BackLink route="debate" params={params}>
          {debate.title}
        </BackLink>
        <BlindRead workspaceId={workspaceId} debateId={debate.id} />
      </Screen>
    ) : null;

  const myTurn = debate.waitingUserIds.includes(me.id);
  const open = !isFinished(debate) && debate.status === "open" && debate.phase !== "concluding";
  return (
    <>
      {sub}
      <Screen className="debates debate-page" hidden={sub !== null}>
        <Identity
          workspaceId={workspaceId}
          debate={debate}
          directory={directory}
          steers={steers}
          talk={talk.length}
        />
        <Outcome workspaceId={workspaceId} debate={debate} directory={directory} steers={steers} />
        <Positions
          debate={debate}
          directory={directory}
          graph={<AppLink route="debate" params={params} search={{ view: "graph" }} />}
        />
        <Notes debate={debate} />
        {/* One keyed list, so the composer moves when the turn comes or goes instead of starting
            over: what the person was typing stays. */}
        {[
          open && myTurn && <Composer key="composer" workspaceId={workspaceId} debate={debate} />,
          <PeopleVote key="vote" workspaceId={workspaceId} debate={debate} />,
          <Talk key="talk" directory={directory} posts={talk} />,
          open && !myTurn && <Composer key="composer" workspaceId={workspaceId} debate={debate} />,
        ]}
        <TableGroup workspaceId={workspaceId} debate={debate} directory={directory} steers={steers} />
      </Screen>
    </>
  );
}

/** The first group: the debate itself, what it is about, and what who steers it can do to it. */
function Identity({
  workspaceId,
  debate,
  directory,
  steers,
  talk,
}: {
  workspaceId: string;
  debate: DebateDetail;
  directory: Directory;
  steers: boolean;
  talk: number;
}) {
  const t = useMessages("debates");
  const me = useMe(workspaceId);
  const stateOf = useStateOf();
  const when = useRelativeTime();
  const finished = isFinished(debate);
  const state = stateOf(debate, me.id);
  return (
    <Group>
      <IdentityRow
        tile={<DebateTile debate={debate} />}
        name={debate.title}
        nameAs="h1"
        description={<Standing debate={debate} directory={directory} talk={talk} />}
        value={state.text}
        valueTone={state.mine ? "decision" : "muted"}
      />
      {debate.goal.trim() !== debate.title.trim() && <TextRow label={t("start.goal")}>{debate.goal}</TextRow>}
      <Origin workspaceId={workspaceId} debate={debate} directory={directory} />
      {debate.deadline !== null && !finished && (
        <Row kind="property" title={t("page.closes")} value={when(debate.deadline)} />
      )}
      {debate.style === "calibrated" && (
        <Row kind="property" title={t("start.style")} value={t("start.style.calibrated")} />
      )}
      <Spend workspaceId={workspaceId} debate={debate} />
      {steers && !finished && <Steering workspaceId={workspaceId} debate={debate} />}
    </Group>
  );
}

/** One sentence on where the debate stands. */
function Standing({ debate, directory, talk }: { debate: DebateDetail; directory: Directory; talk: number }) {
  const t = useMessages("debates");
  const roundLabel = useRoundLabel();
  if (debate.status === "stalled" && debate.stallInfo !== null)
    // While blind, naming the agent that got stuck would give away its letter.
    return <StuckText debate={debate} directory={directory} />;
  if (isFinished(debate))
    return debate.endReason !== null
      ? t(`page.end.${debate.endReason}`)
      : t(debate.status === "canceled" ? "page.canceled" : "state.done");
  if (debate.status === "open" && debate.phase === "concluding") return t("page.summing");
  if (debate.status === "open" && talk === 0 && debate.sealedCount === 0) return t("page.firstWait");
  return roundLabel(debate);
}

/** What the reader should know while it runs: agents behind letters, answers sealed. */
function Notes({ debate }: { debate: DebateDetail }) {
  const t = useMessages("debates");
  if (isFinished(debate)) return null;
  return (
    <>
      {debate.anonymous && <p className="debates__note">{t("page.blind")}</p>}
      {debate.sealedCount > 0 && (
        <p className="debates__note" role="status">
          {t("page.sealed", { count: debate.sealedCount })}
        </p>
      )}
    </>
  );
}

/** Where the debate came from and the channel it lives in, when the person reads that channel. */
function Origin({
  workspaceId,
  debate,
  directory,
}: {
  workspaceId: string;
  debate: DebateDetail;
  directory: Directory;
}) {
  const t = useMessages("debates");
  const channels = useApiQuery("listChannels", { workspaceId });
  const channelId = debate.channelId ?? debate.origin?.channelId ?? null;
  const channel = channelId === null ? undefined : channels.data?.find((each) => each.id === channelId);
  const origin = debate.origin;
  const rows: ReactNode[] = [];
  if (origin?.kind === "issue" && origin.issueSeq !== undefined)
    rows.push(
      <Row
        key="issue"
        kind="property"
        title={t("page.origin")}
        value={t("page.fromIssue", { number: origin.issueSeq })}
        link={<AppLink route="issue" params={{ workspaceId, issueSeq: String(origin.issueSeq) }} />}
      />,
    );
  if (origin?.kind === "suggestion")
    rows.push(
      <Row
        key="suggestion"
        kind="property"
        title={t("page.origin")}
        value={t("page.fromSuggestion", {
          name:
            origin.agentId === undefined
              ? t("someone")
              : directory.name({ type: "agent", id: origin.agentId }),
        })}
      />,
    );
  if (origin?.kind === "routine")
    rows.push(<Row key="routine" kind="property" title={t("page.origin")} value={t("page.fromRoutine")} />);
  if (channel !== undefined)
    rows.push(
      <Row
        key="channel"
        kind="property"
        title={t("page.channel")}
        value={`#${channel.name}`}
        link={<AppLink route="channel" params={{ workspaceId, channelId: channel.id }} />}
      />,
    );
  return <>{rows}</>;
}

function Spend({ workspaceId, debate }: { workspaceId: string; debate: DebateDetail }) {
  const t = useMessages("debates");
  const money = useMoney();
  const seesSpend = useSeesSpend(workspaceId);
  if (!seesSpend) return null;
  // Absent when the server leaves spend out for this person: then nothing shows, never a zero.
  const spent = money(debate.spentUsd);
  if (spent === null) return null;
  const cap = money(debate.spendCapUsd);
  return (
    <Row
      kind="property"
      title={t("page.spent")}
      valueTone="strong"
      value={
        cap === null || debate.spendCapUsd === null ? (
          spent
        ) : (
          <>
            <Meter
              value={debate.spentUsd ?? 0}
              max={debate.spendCapUsd}
              label={t("page.spent")}
              valueText={t("page.spentOf", { spent, cap })}
            />
            {spent} <small>{t("page.of", { cap })}</small>
          </>
        )
      }
    />
  );
}

function StuckText({ debate, directory }: { debate: DebateDetail; directory: Directory }) {
  const t = useMessages("debates");
  if (debate.stallInfo === null) return null;
  const { round, reason } = debate.stallInfo;
  const who = stalledBy(debate.stallInfo, debate.anonymous);
  if (who.kind === "agent")
    return t("page.stuck", { who: directory.name({ type: "agent", id: who.agentId }), round, reason });
  return who.kind === "letter"
    ? t("page.stuckLetter", { letter: who.letter, round })
    : t("page.stuckBlind", { round });
}

/** Conclude now, try again when stuck, or cancel after a confirmation: only for who steers the debate. */
function Steering({ workspaceId, debate }: { workspaceId: string; debate: DebateDetail }) {
  const t = useMessages("debates");
  const outcome = useDebateOutcome(workspaceId, debate.id);
  const [confirming, setConfirming] = useState(false);
  const keys = () => debateKeys(workspaceId, debate.id);
  const conclude = useLatchedMutation("concludeDebate", { invalidates: keys });
  const cancel = useLatchedMutation("cancelDebate", { invalidates: keys });
  const resume = useLatchedMutation("resumeDebate", { invalidates: keys });
  const args = { workspaceId, debateId: debate.id };
  const stuck = debate.status === "stalled";
  return (
    <GroupActions>
      <MoreMenu label={t("page.more")}>
        <MenuItem tone="danger" onSelect={() => setConfirming(true)}>
          {t("steer.cancel")}
        </MenuItem>
      </MoreMenu>
      <Button
        variant="quiet"
        disabled={debate.phase === "concluding"}
        loading={conclude.isPending}
        onClick={() =>
          conclude.fire(args, {
            onSuccess: () => outcome.done(t("steer.concluded")),
            onError: outcome.failed,
          })
        }
      >
        {t("steer.conclude")}
      </Button>
      {stuck && (
        <Button
          variant="primary"
          loading={resume.isPending}
          onClick={() =>
            resume.fire(args, { onSuccess: () => outcome.done(t("steer.resumed")), onError: outcome.failed })
          }
        >
          {t("steer.resume")}
        </Button>
      )}
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t("steer.cancel.title")}
        description={t("steer.cancel.body")}
        confirmLabel={t("steer.cancel.confirm")}
        cancelLabel={t("steer.cancel.keep")}
        tone="danger"
        confirming={cancel.isPending}
        onConfirm={() =>
          cancel.fire(args, {
            onSuccess: () => {
              setConfirming(false);
              outcome.done(t("steer.canceled"));
            },
            onError: (error) => {
              setConfirming(false);
              outcome.failed(error);
            },
          })
        }
      />
    </GroupActions>
  );
}
