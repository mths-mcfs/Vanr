// A channel or a direct message, in one column for reading: what stands above it (a channel's topic and
// its "more" menu, or who the agent is), its history with the agents at work below it, the person's
// private drafts, who is typing, and the composer (or, for someone reading a public channel they have not
// joined, a way to join). The column beside it shows the name, so the heading is there for who can't see
// it. A channel's people, pins and settings open in a drawer from the "more" menu. A channel this person
// cannot read looks exactly like one that does not exist.
import { useQueryClient } from "@tanstack/react-query";
import { prefixKey, useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import type { Channel, Message } from "@vanr/contract";
import { Button, Icon, Menu, MenuContent, MenuItem, MenuTrigger, Screen, Spinner } from "@vanr/ui";
import { Lock, MoreHorizontal, Pin, Settings2, Users, WifiOff } from "lucide-react";
import { type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { useGo, useRouteParams, useSearch } from "../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle, useErrorMessage } from "../../app/screens.tsx";
import { useLocale, useMessages } from "../../i18n/react.tsx";
import { useClock } from "../../platform/clock.tsx";
import { useChannelSubscription, useRealtimeStatus } from "../../realtime/react.tsx";
import { useDirectory } from "../control/cards.ts";
import { AgentDmHeader, useStarters } from "./AgentDmHeader.tsx";
import { ChannelDrawer, type ChannelPanel, usePinToggle } from "./ChannelPanels.tsx";
import { Composer } from "./Composer.tsx";
import { ConversationProvider, useConversation } from "./context.tsx";
import { Drafts } from "./Drafts.tsx";
import {
  setScrollPrepending,
  useChannelRunsHydration,
  useFollowEnd,
  useForgetChannel,
  useHasShowingRuns,
  useHistory,
  useLiveAgents,
  useMarkRead,
  useSubscribedRuns,
  useTicker,
  useTypingPeople,
  useTypingSignal,
  useWorkingRuns,
} from "./hooks.ts";
import { LiveRuns } from "./LiveRuns.tsx";
import { LANDING_MS, showing } from "./live.ts";
import { MessageItem } from "./Message.tsx";
import { dayKey, MessageLog, type PrependAnchor } from "./MessageLog.tsx";
import { AgentNotices } from "./Notices.tsx";
import { RecapButton } from "./Recap.tsx";
import { SectorCue } from "./sector.tsx";
import { ThreadPanel } from "./Thread.tsx";

// A thread id makes an address of its own: not blank, and not a dot segment the browser would resolve away.
const ThreadAddress = z.object({
  thread: z
    .string()
    .min(1)
    .max(64)
    .refine((id) => id.trim() !== "" && id !== "." && id !== "..")
    .optional(),
});
const NO_THREAD: z.infer<typeof ThreadAddress> = {};
const EMPTY_APPROVAL_IDS: ReadonlySet<string> = new Set();
const EMPTY_ANSWERS: ReadonlySet<string> = new Set();

/** A message to bring on screen; `at` changes on every request, even for the same message. */
type Focus = { id: string; at: number };

type Kind =
  | { kind: "channel"; channel: Channel }
  | { kind: "person"; userId: string }
  | { kind: "agent"; agentId: string };

function DayLabel({ iso, now }: { iso: string; now: number }) {
  const t = useMessages("chat");
  const { locale } = useLocale();
  const key = dayKey(iso);
  const label =
    key === dayKey(new Date(now).toISOString())
      ? t("day.today")
      : key === dayKey(new Date(now - 86_400_000).toISOString())
        ? t("day.yesterday")
        : new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long" }).format(
            new Date(iso),
          );
  return (
    <h2 className="chat-day">
      <span>{label}</span>
    </h2>
  );
}

/** Draws again at the next local midnight, so "today" and "yesterday" stay true in an idle conversation. */
function useMidnight(): number {
  const clock = useClock();
  const [, setDay] = useState(0);
  const at = clock.now();
  useEffect(() => {
    const next = new Date(at);
    next.setHours(24, 0, 0, 0);
    return clock.setTimer(() => setDay((day) => day + 1), next.getTime() - at + 1);
  }, [at, clock]);
  // Local noon stays constant all day (preserving memoization) and stays on yesterday across DST shifts.
  const noon = new Date(at);
  noon.setHours(12, 0, 0, 0);
  return noon.getTime();
}

/** Hydrates the channel's active-run store immediately on open, in parallel with history, without re-rendering siblings. */
function ChannelRunsHydrator({ workspaceId, channelId }: { workspaceId: string; channelId: string }) {
  useChannelRunsHydration(workspaceId, channelId);
  return null;
}

/** Subscribes to streaming run updates and the 1s elapsed ticker in isolation from History/MessageLog/Composer. */
function ChannelLiveRuns({
  workspaceId,
  channelId,
  answers,
  scope,
  shownApprovalIds,
}: {
  workspaceId: string;
  channelId: string;
  answers: ReadonlySet<string>;
  scope: RefObject<HTMLDivElement | null>;
  shownApprovalIds: ReadonlySet<string>;
}) {
  const { runs, refetch } = useSubscribedRuns(workspaceId, channelId);
  // The clock ticks only while a run is live or has just ended: an idle conversation stays still.
  const clockNow = useClock().now();
  const moving = runs.some((run) => run.endedAt === null || clockNow - run.endedAt < LANDING_MS);
  const now = useTicker(moving, 1000);
  const live = showing(runs, answers, now);
  const onCheck = useCallback(() => void refetch(), [refetch]);
  return (
    <LiveRuns runs={live} now={now} onCheck={onCheck} scope={scope} shownApprovalIds={shownApprovalIds} />
  );
}

function TypingLine({ userIds }: { userIds: string[] }) {
  const t = useMessages("chat");
  const { directory } = useConversation();
  const names = userIds.map((id) => directory.personName(id));
  const text =
    names.length === 0
      ? ""
      : names.length === 1
        ? t("typing.one", { name: names[0] ?? "" })
        : names.length === 2
          ? t("typing.two", { first: names[0] ?? "", second: names[1] ?? "" })
          : t("typing.many");
  return (
    <p className="chat-typing" aria-live="polite">
      {text}
    </p>
  );
}

function JoinBar({ channel }: { channel: Channel }) {
  const t = useMessages("chat");
  const describe = useErrorMessage("chat");
  const { workspaceId } = useConversation();
  const join = useApiMutation("joinChannel", {
    invalidates: () => [{ method: "listChannels", args: { workspaceId } }],
  });
  return (
    <div className="chat-join">
      <p>{t("join.text", { channel: channel.name })}</p>
      <Button
        variant="primary"
        loading={join.isPending}
        onClick={() => join.mutate({ workspaceId, channelId: channel.id })}
      >
        {t("join.action")}
      </Button>
      {join.isError && (
        <p className="chat-note chat-note--danger" role="alert">
          {describe(join.error)}
        </p>
      )}
    </div>
  );
}

function Header({ target, onFocus }: { target: Kind; onFocus: (messageId: string) => void }) {
  const t = useMessages("chat");
  const { directory, workspaceId, sector } = useConversation();
  if (target.kind === "agent") return <AgentDmHeader agentId={target.agentId} />;
  if (target.kind === "person")
    return <h1 className="vr-visually-hidden">{directory.personName(target.userId)}</h1>;
  const { channel } = target;
  const priv = channel.visibility === "private";
  return (
    <header className="chat__head">
      <h1 className="vr-visually-hidden">
        {channel.name} {priv ? t("room.private") : t("room.public")}
      </h1>
      {priv && <Icon icon={Lock} size="sm" />}
      <SectorCue workspaceId={workspaceId} sector={sector} />
      <p className="chat__topic" title={channel.topic}>
        {channel.topic}
      </p>
      <ChannelTools channel={channel} onFocus={onFocus} />
    </header>
  );
}

function History({
  target,
  member,
  unreadAtOpen,
  focus,
  onOpenThread,
  onLost,
}: {
  target: Kind;
  member: boolean;
  unreadAtOpen: number;
  focus: Focus | null;
  onOpenThread: (rootId: string) => void;
  /** The person can no longer read the channel. */
  onLost: () => void;
}) {
  const t = useMessages("chat");
  const common = useMessages("common");
  const describe = useErrorMessage("chat");
  const { workspaceId, channelId, me } = useConversation();
  const history = useHistory(workspaceId, channelId, me.userId);
  const liveAgents = useLiveAgents(workspaceId, channelId, null);
  const typing = useTypingPeople(channelId, me.userId);
  const signal = useTypingSignal(channelId);
  const status = useRealtimeStatus();
  const [quoting, setQuoting] = useState<Message | null>(null);
  const starters = useStarters(workspaceId, target.kind === "agent" ? target.agentId : undefined);
  const { scroller, content, atEnd, onScroll } = useFollowEnd(history.latest.isSuccess);
  const root = useRef<HTMLDivElement>(null);
  // Older messages are on their way in at the start: the list keeps the place from its end.
  const prepending = useRef(false);
  const prependSnapshot = useRef<PrependAnchor | null>(null);
  const [unread] = useState(unreadAtOpen);

  const { messages } = history;
  const hasLiveRuns = useHasShowingRuns(workspaceId, channelId, messages.length === 0);
  const lastServer = [...messages].reverse().find((message) => message.local === undefined);
  useMarkRead(workspaceId, channelId, member, lastServer?.id);
  const answers = useMemo(() => new Set(messages.map((message) => message.id)), [messages]);
  const shownApprovalIds = useMemo(
    () =>
      new Set(
        messages.flatMap((message) =>
          message.deletedAt == null &&
          message.meta.retracted === undefined &&
          message.meta.approvalId !== undefined
            ? [message.meta.approvalId]
            : [],
        ),
      ),
    [messages],
  );
  const { lost } = history;
  useEffect(() => {
    if (lost) onLost();
  }, [lost, onLost]);
  const dayNoon = useMidnight();
  const jumpTo = useCallback(() => {
    root.current?.querySelector(".chat-live")?.scrollIntoView({ block: "nearest" });
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: once older loading settles, clear any pending prepend state.
  useLayoutEffect(() => {
    if (!history.loadingOlder) {
      prepending.current = false;
      prependSnapshot.current = null;
      setScrollPrepending(scroller.current, false);
    }
  }, [messages[0]?.id, history.loadingOlder, scroller]);

  const loadOlder = () => {
    prepending.current = true;
    const box = scroller.current;
    if (box !== null) {
      setScrollPrepending(box, true);
      prependSnapshot.current = {
        firstId: messages[0]?.id,
        scrollHeight: box.scrollHeight,
        scrollTop: box.scrollTop,
      };
    }
    void history.loadOlder();
  };

  const onQuote = useCallback((message: Message) => setQuoting(message), []);
  const onClearQuote = useCallback(() => setQuoting(null), []);
  const isChannelMember = target.kind === "channel" && member;
  const pin = usePinToggle(isChannelMember);
  const onRetry = history.retry;
  const renderDay = useCallback((iso: string) => <DayLabel iso={iso} now={dayNoon} />, [dayNoon]);
  const renderMessage = useCallback(
    (message: Message, continued: boolean) => (
      <MessageItem
        message={message}
        continued={continued}
        onQuote={onQuote}
        onRetry={onRetry}
        onOpenThread={onOpenThread}
        {...(isChannelMember && { pin })}
      />
    ),
    [onQuote, onRetry, onOpenThread, isChannelMember, pin],
  );
  const audience = useMemo(() => ({ isDm: target.kind !== "channel" }), [target.kind]);
  const attach = useMemo(() => ({ workspaceId, channelId }), [workspaceId, channelId]);

  const placeholder =
    target.kind === "channel"
      ? t("composer.hintChannel", { channel: target.channel.name })
      : t("composer.hintDm");

  if (history.latest.isPending) return <ScreenLoading />;
  if (history.latest.isError)
    return (
      <div className="chat__body" ref={root}>
        <div className="chat__scroll">
          <div className="chat__column">
            <ScreenError
              title={t("history.failed")}
              error={history.latest.error}
              onRetry={() => void history.latest.refetch()}
              namespace="chat"
            />
            <ChannelLiveRuns
              workspaceId={workspaceId}
              channelId={channelId}
              answers={EMPTY_ANSWERS}
              scope={root}
              shownApprovalIds={EMPTY_APPROVAL_IDS}
            />
          </div>
        </div>
      </div>
    );

  return (
    <div className="chat__body" ref={root}>
      <div className="chat__scroll" ref={scroller} onScroll={onScroll}>
        <div className="chat__column" ref={content}>
          {history.canLoadOlder && (
            <div className="chat__older">
              <Button size="sm" variant="ghost" loading={history.loadingOlder} onClick={loadOlder}>
                {t("history.older")}
              </Button>
              {history.olderError !== null && (
                <p className="chat-note chat-note--danger" role="alert">
                  {t("history.olderFailed", { error: describe(history.olderError) })}
                </p>
              )}
            </div>
          )}
          {messages.length === 0 && !hasLiveRuns ? (
            <p className="chat-empty">
              {target.kind === "channel" ? t("history.emptyChannel") : t("history.emptyDm")}
            </p>
          ) : (
            <MessageLog
              messages={messages}
              unreadAtOpen={unread}
              scroller={scroller}
              atEnd={atEnd}
              prepending={prepending}
              prependSnapshot={prependSnapshot}
              focus={focus}
              label={t("history.label")}
              hasHeader={history.canLoadOlder}
              renderDay={renderDay}
              renderMessage={renderMessage}
            />
          )}
          <ChannelLiveRuns
            workspaceId={workspaceId}
            channelId={channelId}
            answers={answers}
            scope={root}
            shownApprovalIds={shownApprovalIds}
          />
          <Drafts threadId={null} />
        </div>
      </div>
      <TypingLine userIds={typing} />
      <WorkingNotice workspaceId={workspaceId} channelId={channelId} onJump={jumpTo} />
      <AgentNotices />
      {status === "reconnecting" && (
        <p className="chat-note chat__offline" role="status">
          <Icon icon={WifiOff} size="sm" />
          {t("offline.text")}
        </p>
      )}
      {member || target.kind !== "channel" ? (
        <Composer
          quoting={quoting}
          onClearQuote={onClearQuote}
          onSend={history.send}
          onTyping={signal}
          placeholder={placeholder}
          draftId={`chat:${channelId}`}
          audience={audience}
          liveAgents={liveAgents}
          attach={attach}
          starters={starters}
        />
      ) : (
        <JoinBar channel={target.channel} />
      )}
      {history.latest.isFetching && (
        <span className="vr-visually-hidden" role="status">
          {common("state.loading")}
        </span>
      )}
    </div>
  );
}

function ConversationView({
  channelId,
  target,
  member,
  unread,
}: {
  channelId: string;
  target: Kind;
  member: boolean;
  /** Unread messages when the conversation opened: the "New" line goes above them. */
  unread: number;
}) {
  const { workspaceId } = useRouteParams("home");
  useChannelSubscription(channelId);
  const { thread } = useSearch(ThreadAddress, NO_THREAD);
  const go = useGo();
  // The open thread lives in the address, so a link or a reload brings it back.
  const showThread = useCallback(
    (rootId: string | undefined) => {
      const search = rootId === undefined ? {} : { thread: rootId };
      if (target.kind === "person") void go("dmPerson", { workspaceId, userId: target.userId }, { search });
      else void go("channel", { workspaceId, channelId }, { search });
    },
    [go, target, workspaceId, channelId],
  );
  const openThread = useCallback((rootId: string) => showThread(rootId), [showThread]);
  // Once the person lost the channel nothing of it stays on screen, its name included.
  const [lost, setLost] = useState(false);
  const onLost = useCallback(() => setLost(true), []);
  const [focus, setFocus] = useState<Focus | null>(null);
  const onFocus = useCallback((id: string) => setFocus({ id, at: Date.now() }), []);
  if (lost) return <Forgotten workspaceId={workspaceId} channelId={channelId} />;
  return (
    <ConversationProvider workspaceId={workspaceId} channelId={channelId} member={member}>
      <ChannelRunsHydrator workspaceId={workspaceId} channelId={channelId} />
      <div className="chat" data-thread={thread !== undefined || undefined}>
        <div className="chat__main">
          <Header target={target} onFocus={onFocus} />
          <History
            target={target}
            member={member}
            unreadAtOpen={unread}
            focus={focus}
            onOpenThread={openThread}
            onLost={onLost}
          />
        </div>
        {thread !== undefined && (
          <ThreadPanel key={thread} rootId={thread} member={member} onClose={() => showThread(undefined)} />
        )}
      </div>
    </ConversationProvider>
  );
}

/** The recap, and the "more" menu that opens the channel's people, pins or settings in a drawer. */
function ChannelTools({ channel, onFocus }: { channel: Channel; onFocus: (messageId: string) => void }) {
  const t = useMessages("chat");
  const { member } = useConversation();
  const [open, setOpen] = useState<ChannelPanel | null>(null);
  return (
    <div className="chat__tools">
      <RecapButton onOpenMessage={onFocus} />
      <Menu>
        <MenuTrigger asChild>
          <button type="button" className="chat-icon-button" aria-label={t("more.label")}>
            <Icon icon={MoreHorizontal} size="sm" />
          </button>
        </MenuTrigger>
        <MenuContent align="end">
          <MenuItem icon={<Icon icon={Users} size="sm" />} onSelect={() => setOpen("members")}>
            {t("people.button")}
          </MenuItem>
          <MenuItem icon={<Icon icon={Pin} size="sm" />} onSelect={() => setOpen("pins")}>
            {t("pins.button")}
          </MenuItem>
          {member && (
            <MenuItem icon={<Icon icon={Settings2} size="sm" />} onSelect={() => setOpen("settings")}>
              {t("setup.button")}
            </MenuItem>
          )}
        </MenuContent>
      </Menu>
      {open !== null && <ChannelDrawer channel={channel} panel={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

/** A channel the person lost: the not-found screen, with everything of the channel cleared. */
function Forgotten({ workspaceId, channelId }: { workspaceId: string; channelId: string }) {
  useForgetChannel(workspaceId, channelId);
  return <NotFound />;
}

/** Above the composer: which agents are at work here, with a way to the run. */
function WorkingNotice({
  workspaceId,
  channelId,
  onJump,
}: {
  workspaceId: string;
  channelId: string;
  onJump: () => void;
}) {
  const t = useMessages("chat");
  const { directory } = useConversation();
  const { count, agentIds } = useWorkingRuns(workspaceId, channelId);
  if (count === 0) return null;
  const agents = [...new Set(agentIds.map((agentId) => directory.agentName(agentId)))].join(", ");
  return (
    <p className="chat-note chat__working">
      <span>{t("run.notice", { count, agents })}</span>
      <button type="button" className="app-link-button" onClick={onJump}>
        {t("run.jump")}
      </button>
    </p>
  );
}

/** No conversation here: one sentence on the sheet, and what to do about it. */
function NotFound() {
  const t = useMessages("chat");
  return (
    <Screen width="narrow" className="chat-missing">
      <h1 className="chat-missing__title">{t("missing.title")}</h1>
      <p className="chat-missing__text">{t("missing.text")}</p>
    </Screen>
  );
}

/** A conversation that could not be opened: what failed, why, and a retry. */
function Failed({ title, error, onRetry }: { title: string; error: unknown; onRetry: () => void }) {
  return (
    <>
      <h1 className="vr-visually-hidden">{title}</h1>
      <ScreenError title={title} error={error} onRetry={onRetry} namespace="chat" />
    </>
  );
}

export function ChannelScreen() {
  const t = useMessages("chat");
  const { workspaceId, channelId } = useRouteParams("channel");
  const channels = useApiQuery("listChannels", { workspaceId });
  const dms = useApiQuery("getDms", { workspaceId });
  const channel = channels.data?.find((candidate) => candidate.id === channelId);
  const dm = dms.data?.find((candidate) => candidate.channelId === channelId);
  const failedToLoad = channels.isError || dms.isError;
  const loaded = channels.data !== undefined && dms.data !== undefined;
  useDocumentTitle(
    dm !== undefined
      ? dm.with.name
      : channel !== undefined
        ? `#${channel.name}`
        : failedToLoad
          ? t("room.failed")
          : loaded
            ? t("missing.title")
            : undefined,
  );
  if (channels.isPending || dms.isPending) return <ScreenLoading />;
  if (channels.isError || dms.isError) {
    const failed = channels.isError ? channels : dms;
    return <Failed title={t("room.failed")} error={failed.error} onRetry={() => void failed.refetch()} />;
  }
  if (dm !== undefined) {
    const target: Kind =
      dm.with.type === "agent"
        ? { kind: "agent", agentId: dm.with.id }
        : { kind: "person", userId: dm.with.id };
    return (
      <ConversationView key={channelId} channelId={channelId} target={target} member unread={dm.unread} />
    );
  }
  // Not listed: it never existed, or the person lost it; either way nothing of it stays cached.
  if (channel === undefined) return <Forgotten workspaceId={workspaceId} channelId={channelId} />;
  return (
    <ConversationView
      key={channelId}
      channelId={channelId}
      target={{ kind: "channel", channel }}
      member={channel.isMember}
      unread={channel.isMember ? channel.unreadCount : 0}
    />
  );
}

/** A direct message with a person, opened (or found) on the way in. */
function DirectScreen({ target }: { target: Extract<Kind, { kind: "person" }> }) {
  const t = useMessages("chat");
  const { workspaceId } = useRouteParams("home");
  const directory = useDirectory(workspaceId);
  const opened = useApiQuery(
    "createDm",
    { workspaceId, body: { userId: target.userId } },
    { staleTime: Number.POSITIVE_INFINITY },
  );
  const dms = useApiQuery("getDms", { workspaceId });
  // A direct message opened for the first time has no message yet: nothing else would list it.
  const queryClient = useQueryClient();
  const client = useVanrClient();
  const openedId = opened.data?.channelId;
  useEffect(() => {
    if (openedId === undefined) return;
    void queryClient.invalidateQueries({
      queryKey: prefixKey(client, { method: "getDms", args: { workspaceId } }),
    });
  }, [openedId, queryClient, client, workspaceId]);
  useDocumentTitle(opened.isError ? t("dm.failed") : directory.personName(target.userId));
  // The unread count is read once, when the conversation opens: it waits for the list that carries it.
  if (opened.isPending || dms.isPending)
    return (
      <Screen width="narrow" aria-busy="true">
        <Spinner label={t("dm.starting")} />
      </Screen>
    );
  if (opened.isError)
    return <Failed title={t("dm.failed")} error={opened.error} onRetry={() => void opened.refetch()} />;
  return (
    <ConversationView
      key={opened.data.channelId}
      channelId={opened.data.channelId}
      target={target}
      member
      unread={dms.data?.find((dm) => dm.channelId === opened.data.channelId)?.unread ?? 0}
    />
  );
}

export function DmPersonScreen() {
  const { userId } = useRouteParams("dmPerson");
  return <DirectScreen key={userId} target={{ kind: "person", userId }} />;
}
