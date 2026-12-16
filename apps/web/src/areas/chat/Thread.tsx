// A thread: the message that opened it, its replies, the agents at work in it, the person's private
// drafts for it, and a composer that answers inside it. It opens beside the channel or as a page of its
// own. Following it is anyone's choice, and so is muting an agent in it (it then speaks there only when
// mentioned); closing, reopening and taking it out of the archive belong to whoever may manage it. A
// thread nobody answered or followed yet has no record on the server: the panel still opens.

import { useQueryClient } from "@tanstack/react-query";
import { prefixKey, useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import type { Message, ThreadInfo, ThreadState } from "@vanr/contract";
import {
  Button,
  Icon,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  Screen,
  Skeleton,
} from "@vanr/ui";
import { ArrowLeft, Bell, BellOff, Maximize2, Mic, MicOff, MoreHorizontal, X } from "lucide-react";
import {
  Fragment,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AppLink, useRouteParams } from "../../app/navigation.tsx";
import { ScreenLoading, useDocumentTitle, useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useClock } from "../../platform/clock.tsx";
import { useChannelSubscription } from "../../realtime/react.tsx";
import { useOutcome } from "../control/shared.tsx";
import { Composer } from "./Composer.tsx";
import { ConversationProvider, useConversation } from "./context.tsx";
import { Drafts } from "./Drafts.tsx";
import {
  PAGE,
  useForgetChannel,
  useHistory,
  useLiveAgents,
  useLiveRuns,
  useTicker,
  useTypingSignal,
} from "./hooks.ts";
import { LiveRuns } from "./LiveRuns.tsx";
import { LANDING_MS, showing } from "./live.ts";
import { MessageItem } from "./Message.tsx";
import { AgentNotices } from "./Notices.tsx";
import { RecapButton } from "./Recap.tsx";

const NEXT_STATE: Record<ThreadState, "close" | "reopen" | "unarchive"> = {
  open: "close",
  closed: "reopen",
  archived: "unarchive",
};

const ACTION_TEXT = {
  close: { label: "thread.shut", done: "thread.shutDone" },
  reopen: { label: "thread.reopen", done: "thread.reopenDone" },
  unarchive: { label: "thread.unarchive", done: "thread.unarchiveDone" },
} as const;

const EXCERPT = 80;
/** Two replies of one author closer than this read as one, as in the channel. */
const RUN_OF_MESSAGES_MS = 5 * 60_000;

/**
 * What else can be done with the thread, in one menu: muting an agent in it (it then carries on only
 * when mentioned) and, for whoever may manage it, closing, reopening or bringing it back from the
 * archive. Nothing to offer, no menu.
 */
function ThreadMenu({
  rootId,
  info,
  agentIds,
}: {
  rootId: string;
  info: ThreadInfo | undefined;
  agentIds: readonly string[];
}) {
  const t = useMessages("chat");
  const { workspaceId, member, directory } = useConversation();
  const outcome = useOutcome();
  const stale = () => [
    { method: "getThread" as const, args: { workspaceId, threadId: rootId } },
    { method: "listThreads" as const, args: { workspaceId } },
  ];
  const mute = useApiMutation("muteThreadAgent", { invalidates: stale });
  const unmute = useApiMutation("unmuteThreadAgent", { invalidates: stale });
  const act = useApiMutation("runActionOnThread", { invalidates: stale });
  const muted = info?.mutedAgentIds ?? [];
  // A muted agent stays on the list even once its replies scrolled out of the loaded ones.
  const agents = member ? [...new Set([...agentIds, ...muted])] : [];
  const next = info?.manageable === true ? NEXT_STATE[info.state] : undefined;
  if (agents.length === 0 && next === undefined) return null;
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button
          size="sm"
          variant="ghost"
          aria-label={t("thread.more")}
          loading={mute.isPending || unmute.isPending || act.isPending}
          icon={<Icon icon={MoreHorizontal} size="sm" />}
        />
      </MenuTrigger>
      <MenuContent align="end">
        {agents.map((agentId) => {
          const name = directory.agentName(agentId);
          const quiet = muted.includes(agentId);
          return (
            <MenuItem
              key={agentId}
              icon={<Icon icon={quiet ? Mic : MicOff} size="sm" />}
              onSelect={() =>
                (quiet ? unmute : mute).mutate(
                  { workspaceId, threadId: rootId, agentId },
                  {
                    onSuccess: () => outcome.done(t(quiet ? "mute.offDone" : "mute.onDone", { agent: name })),
                    onError: (error) => outcome.failed(error),
                  },
                )
              }
            >
              {t(quiet ? "mute.off" : "mute.on", { agent: name })}
            </MenuItem>
          );
        })}
        {agents.length > 0 && next !== undefined && <MenuSeparator />}
        {next !== undefined && (
          <MenuItem
            onSelect={() =>
              act.mutate(
                { workspaceId, threadId: rootId, action: next },
                {
                  onSuccess: () => outcome.done(t(ACTION_TEXT[next].done)),
                  onError: (error) => outcome.failed(error),
                },
              )
            }
          >
            {t(ACTION_TEXT[next].label)}
          </MenuItem>
        )}
      </MenuContent>
    </Menu>
  );
}

function Controls({
  rootId,
  info,
  agentIds,
}: {
  rootId: string;
  info: ThreadInfo | undefined;
  agentIds: readonly string[];
}) {
  const t = useMessages("chat");
  const { workspaceId } = useConversation();
  const outcome = useOutcome();
  const stale = () => [
    { method: "getThread" as const, args: { workspaceId, threadId: rootId } },
    { method: "listThreads" as const, args: { workspaceId } },
  ];
  const follow = useApiMutation("followThread", { invalidates: stale });
  const unfollow = useApiMutation("unfollowThread", { invalidates: stale });
  const following = info?.following ?? false;
  const toggle = following ? unfollow : follow;
  return (
    <div className="chat-thread__controls">
      <Button
        size="sm"
        variant="ghost"
        aria-pressed={following}
        loading={toggle.isPending}
        onClick={() =>
          toggle.mutate({ workspaceId, threadId: rootId }, { onError: (error) => outcome.failed(error) })
        }
        icon={<Icon icon={following ? Bell : BellOff} size="sm" />}
      >
        {following ? t("thread.tracking") : t("thread.track")}
      </Button>
      <RecapButton threadId={rootId} />
      <ThreadMenu rootId={rootId} info={info} agentIds={agentIds} />
    </div>
  );
}

/** Subscribes to thread-scoped streaming run updates and elapsed ticks in isolation from ThreadPanel/Composer. */
function ThreadLiveRuns({
  workspaceId,
  channelId,
  rootId,
  answers,
  scope,
  shownApprovalIds,
}: {
  workspaceId: string;
  channelId: string;
  rootId: string;
  answers: ReadonlySet<string>;
  scope: RefObject<HTMLElement | null>;
  shownApprovalIds: ReadonlySet<string>;
}) {
  const { runs, active } = useLiveRuns(workspaceId, channelId, rootId);
  const clockNow = useClock().now();
  const moving = runs.some((run) => run.endedAt === null || clockNow - run.endedAt < LANDING_MS);
  const now = useTicker(moving, 1000);
  const live = showing(runs, answers, now);
  const onCheck = useCallback(() => void active.refetch(), [active]);
  return (
    <LiveRuns
      runs={live}
      now={now}
      onCheck={onCheck}
      scope={scope}
      thread={rootId}
      shownApprovalIds={shownApprovalIds}
    />
  );
}

export function ThreadPanel({
  rootId,
  member,
  onClose,
  onLost,
  lead,
}: {
  rootId: string;
  member: boolean;
  /** At the start of the head: on the thread's own page, the way back and into the channel. */
  lead?: ReactNode;
  /** Beside the channel: closes the panel. Left out on the thread's own page. */
  onClose?: () => void;
  /** The person can no longer read the thread's channel. */
  onLost?: () => void;
}) {
  const t = useMessages("chat");
  const common = useMessages("common");
  const describe = useErrorMessage("chat");
  const { workspaceId, channelId, me } = useConversation();
  const info = useApiQuery("getThread", { workspaceId, threadId: rootId });
  const history = useHistory(workspaceId, channelId, me.userId, rootId);
  const liveAgents = useLiveAgents(workspaceId, channelId, rootId);
  const signal = useTypingSignal(channelId);
  const scope = useRef<HTMLElement>(null);
  const [quoting, setQuoting] = useState<Message | null>(null);

  const { messages, lost } = history;
  useEffect(() => {
    if (lost) onLost?.();
  }, [lost, onLost]);
  const root = messages.find((message) => message.id === rootId);
  // The panel holds the latest page of replies; live ones push the oldest out (no paging up yet).
  const known = messages.filter((message) => message.id !== rootId);
  const replies = known.slice(-PAGE);
  const answers = useMemo(() => new Set(messages.map((message) => message.id)), [messages]);
  const showsLog = !history.latest.isPending && !history.latest.isError && root !== undefined;
  const shownApprovalIds = useMemo(
    () =>
      new Set(
        showsLog
          ? [root, ...replies].flatMap((message) =>
              message.deletedAt == null &&
              message.meta.retracted === undefined &&
              message.meta.approvalId !== undefined
                ? [message.meta.approvalId]
                : [],
            )
          : [],
      ),
    [showsLog, root, replies],
  );
  // Who answers a message that names no one: the agents in the thread, the root's own agent among them.
  const spoke = [
    ...new Set(
      [...replies, ...(root === undefined ? [] : [root])].flatMap((message) =>
        message.author.type === "agent" ? [message.author.id] : [],
      ),
    ),
  ];
  // The record of a thread of another channel says nothing here: not its title, nor what it allows.
  const data = info.data?.channelId === channelId ? info.data : undefined;
  const title =
    data !== undefined && data.title !== ""
      ? data.title
      : root !== undefined
        ? root.body.slice(0, EXCERPT)
        : t("thread.untitled");
  const state = data?.state ?? "open";
  // The record and the root count every reply; the panel draws only the latest page of them.
  const replyCount = Math.max(data?.replyCount ?? 0, root?.replyCount ?? 0, known.length);
  const counted = replyCount === 0 ? t("thread.noReplies") : t("thread.replies", { count: replyCount });

  return (
    <section
      className="chat-thread"
      aria-label={t("thread.label")}
      ref={scope}
      data-page={onClose === undefined || undefined}
    >
      <header className="chat-thread__head">
        {/* The title is the root message or names it, and the list or the sidebar shows it: here it
            only names the region. */}
        <h2 className="vr-visually-hidden">{title}</h2>
        {lead}
        {state !== "open" && <span className="chat-thread__state">{t(`thread.state.${state}`)}</span>}
        <span className="chat-thread__fill" />
        {(data !== undefined || root !== undefined) && (
          <Controls rootId={rootId} info={data} agentIds={spoke} />
        )}
        {onClose !== undefined && (
          <div className="chat-thread__window">
            {/* A thread with no record yet has no page of its own: it lives beside its channel. */}
            {data !== undefined && (
              <AppLink
                className="chat-icon-button"
                route="thread"
                params={{ workspaceId, threadId: rootId }}
                aria-label={t("thread.page")}
              >
                <Icon icon={Maximize2} size="sm" />
              </AppLink>
            )}
            <button
              type="button"
              className="chat-icon-button"
              aria-label={t("thread.hide")}
              onClick={onClose}
            >
              <Icon icon={X} size="sm" />
            </button>
          </div>
        )}
      </header>
      {info.isError && info.error.status !== 404 && (
        <p className="chat-note chat-note--danger chat-thread__problem" role="alert">
          {t("thread.infoFailed")}{" "}
          <button type="button" className="app-link-button" onClick={() => void info.refetch()}>
            {common("action.retry")}
          </button>
        </p>
      )}
      <div className="chat-thread__scroll">
        {history.latest.isPending ? (
          <div aria-busy="true">
            <span className="vr-visually-hidden" role="status">
              {common("state.loading")}
            </span>
            <Skeleton shape="block" />
            <Skeleton />
          </div>
        ) : history.latest.isError ? (
          <p className="chat-note chat-note--danger" role="alert">
            {t("thread.failed", { error: describe(history.latest.error) })}{" "}
            <button type="button" className="app-link-button" onClick={() => void history.latest.refetch()}>
              {common("action.retry")}
            </button>
          </p>
        ) : root === undefined ? (
          <p className="chat-note">{t("thread.missing")}</p>
        ) : (
          <div className="chat__log" role="log" aria-label={t("thread.log")}>
            <MessageItem message={root} continued={false} onQuote={setQuoting} onRetry={history.retry} />
            <p className="chat-thread__count">{counted}</p>
            {replies.map((message, index) => {
              const previous = replies[index - 1];
              // Grouped as in the channel: same author, same day, within a few minutes.
              const continued =
                previous !== undefined &&
                previous.author.id === message.author.id &&
                previous.author.type === message.author.type &&
                previous.meta.retracted === undefined &&
                new Date(previous.createdAt).toDateString() === new Date(message.createdAt).toDateString() &&
                Date.parse(message.createdAt) - Date.parse(previous.createdAt) < RUN_OF_MESSAGES_MS;
              return (
                <Fragment key={message.id}>
                  <MessageItem
                    message={message}
                    continued={continued}
                    onQuote={setQuoting}
                    onRetry={history.retry}
                  />
                </Fragment>
              );
            })}
          </div>
        )}
        <ThreadLiveRuns
          workspaceId={workspaceId}
          channelId={channelId}
          rootId={rootId}
          answers={answers}
          scope={scope}
          shownApprovalIds={shownApprovalIds}
        />
        <Drafts threadId={rootId} />
      </div>
      <AgentNotices thread={rootId} />
      {root !== undefined && member && state !== "archived" && (
        <Composer
          quoting={quoting}
          onClearQuote={() => setQuoting(null)}
          onSend={history.send}
          onTyping={signal}
          draftId={`chat:${channelId}:${rootId}`}
          audience={{
            isDm: data?.venue === "dm",
            threadAgentIds: spoke,
            mutedAgentIds: data?.mutedAgentIds ?? [],
          }}
          liveAgents={liveAgents}
          attach={{ workspaceId, channelId, threadId: rootId }}
          placeholder={t("thread.hint")}
        />
      )}
    </section>
  );
}

/** A thread on a page of its own, with the way back to the list and into its channel. */
export function ThreadScreen() {
  const { workspaceId, threadId } = useRouteParams("thread");
  // Each thread is its own page: what one learned (it is gone) never carries to the next.
  return <ThreadPage key={`${workspaceId}/${threadId}`} workspaceId={workspaceId} threadId={threadId} />;
}

function ThreadPage({ workspaceId, threadId }: { workspaceId: string; threadId: string }) {
  const t = useMessages("chat");
  const common = useMessages("common");
  const describe = useErrorMessage("chat");
  const info = useApiQuery("getThread", { workspaceId, threadId });
  const channels = useApiQuery("listChannels", { workspaceId });
  const [lostHere, setLostHere] = useState(false);
  const onLost = useCallback(() => setLostHere(true), []);
  // Gone: the server says so, the panel lost its channel, or the channel is no longer listed. A
  // cached copy of the thread never draws once the person may not read it.
  const refused = info.isError && (info.error.status === 404 || info.error.status === 403);
  const unlisted =
    info.data !== undefined &&
    channels.data !== undefined &&
    !channels.data.some((c) => c.id === info.data.channelId);
  // A channel left out of the list stays gone while each new list still leaves it out, even once the
  // forgotten copy of the thread can't be read again. A list that has it back (the person was added
  // again) lets the thread load.
  const unlistedIn = useRef<string | null>(null);
  if (unlisted) unlistedIn.current = info.data.channelId;
  const stillUnlisted =
    unlistedIn.current !== null &&
    channels.data !== undefined &&
    !channels.data.some((c) => c.id === unlistedIn.current);
  // A list that has the channel back reads the thread again, once, if its last read failed or was
  // refused; a read that fails again stays on the error with its retry.
  const listedAgain = unlistedIn.current !== null && !stillUnlisted;
  const readOnce = useRef(false);
  if (!listedAgain) readOnce.current = false;
  // A refusal holds only while it may come from a read made while the channel was out: one answered
  // while the list leaves it out, or after the list has it back but before that read again. Only a
  // refusal from the read again, or from a read made while the channel was listed, stays gone for
  // this thread, as a loss does: forgetting the cache must not bring a loading state back.
  const excusedAt = useRef<number | null>(null);
  if (refused && (stillUnlisted || (listedAgain && !readOnce.current)))
    excusedAt.current = info.errorUpdatedAt;
  const excused = refused && excusedAt.current === info.errorUpdatedAt;
  const goneFor = useRef<string | null>(null);
  if ((refused && !excused) || lostHere) goneFor.current = threadId;
  const missing = goneFor.current === threadId || stillUnlisted || excused;
  // The channel whose cache the gone page clears, fixed once: the forgotten thread read again must not
  // remount the clearing, which would forget it again, and loop.
  const forgotten = useRef<string | undefined>(undefined);
  if (missing) forgotten.current ??= unlistedIn.current ?? info.data?.channelId;
  const readAgain = info.refetch;
  useEffect(() => {
    if (!listedAgain || !info.isError || readOnce.current) return;
    readOnce.current = true;
    void readAgain();
  }, [listedAgain, info.isError, readAgain]);
  const channelId = missing ? undefined : info.data?.channelId;
  useChannelSubscription(channelId);
  useDocumentTitle(
    missing
      ? t("thread.gone")
      : info.data !== undefined
        ? info.data.title || t("thread.untitled")
        : info.isError
          ? t("thread.pageFailed")
          : undefined,
  );
  const back = (
    <AppLink className="chat-thread__back" route="threads" params={{ workspaceId }}>
      <Icon icon={ArrowLeft} size="sm" />
      {t("thread.back")}
    </AppLink>
  );
  if (missing)
    return (
      <Screen width="narrow" className="chat-thread-gone">
        <ForgetThread workspaceId={workspaceId} threadId={threadId} channelId={forgotten.current} />
        <h1 className="chat-thread-gone__title">{t("thread.gone")}</h1>
        <p className="chat-thread-gone__text">{t("thread.goneText")}</p>
        {back}
      </Screen>
    );
  if (info.isPending || channels.isPending)
    return (
      <>
        <h1 className="vr-visually-hidden">{t("thread.untitled")}</h1>
        <ScreenLoading />
      </>
    );
  if (info.isError || channels.isError)
    return (
      <Screen width="narrow" className="chat-thread-gone">
        <h1 className="chat-thread-gone__title">{t("thread.pageFailed")}</h1>
        <p className="chat-thread-gone__text">{describe(info.isError ? info.error : channels.error)}</p>
        <div className="chat-thread-gone__actions">
          <Button
            variant="primary"
            onClick={() => {
              void info.refetch();
              void channels.refetch();
            }}
          >
            {common("action.retry")}
          </Button>
          {back}
        </div>
      </Screen>
    );
  const thread = info.data;
  const member = channels.data.find((channel) => channel.id === thread.channelId)?.isMember ?? true;
  return (
    <ConversationProvider workspaceId={workspaceId} channelId={thread.channelId} member={member}>
      <div className="chat chat--thread">
        <h1 className="vr-visually-hidden">{thread.title || t("thread.untitled")}</h1>
        <ThreadPanel
          rootId={thread.id}
          member={member}
          onLost={onLost}
          lead={
            <>
              {back}
              {thread.venue === "channel" && (
                <AppLink
                  className="chat-thread__where"
                  route="channel"
                  params={{ workspaceId, channelId: thread.channelId }}
                  search={{ thread: thread.id }}
                >
                  {t("thread.inChannel", { channel: thread.channelName })}
                </AppLink>
              )}
            </>
          }
        />
      </div>
    </ConversationProvider>
  );
}

/** Drops the thread, and its channel when known, from the cache: the person can't read them now. */
function ForgetThread({
  workspaceId,
  threadId,
  channelId,
}: {
  workspaceId: string;
  threadId: string;
  channelId: string | undefined;
}) {
  const queryClient = useQueryClient();
  const client = useVanrClient();
  useEffect(() => {
    queryClient.removeQueries({
      queryKey: prefixKey(client, { method: "getThread", args: { workspaceId, threadId } }),
    });
  }, [queryClient, client, workspaceId, threadId]);
  return channelId === undefined ? null : <ForgetChannel workspaceId={workspaceId} channelId={channelId} />;
}

function ForgetChannel({ workspaceId, channelId }: { workspaceId: string; channelId: string }) {
  useForgetChannel(workspaceId, channelId);
  return null;
}
