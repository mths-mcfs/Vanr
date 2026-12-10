// The Principal Agent's place: a start that is only the composer and three things to ask (the workspace's
// home shows the same), where the first message opens a thread of its own; the thread as a conversation
// with no header (what the agent did is one quiet line, what it made a group that leads to it); and the
// list of the person's threads with it in the sidebar, the ones at work marked. Every thread lives in the
// person's direct message with the agent; a thread of anywhere else opens on the threads' own page.
import "../../styles/chat.css";
import { useQueryClient } from "@tanstack/react-query";
import { prefixKey, useApiMutation, useApiQuery, useRealtimeEvent, useVanrClient } from "@vanr/client/react";
import { Button, EmptyState, Skeleton, Spinner } from "@vanr/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppLink, useGo, useRouteParams } from "../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle, useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useChannelSubscription } from "../../realtime/react.tsx";
import { Composer } from "./Composer.tsx";
import { ConversationProvider, useConversation } from "./context.tsx";
import { newClientId, type Outgoing } from "./hooks.ts";
import { ThreadPanel } from "./Thread.tsx";

/** The sidebar's list is read again this often, besides the events that change it. */
const REFRESH_MS = 60_000;

const noop = () => {};

type Start = { body: string; clientId: string; attachments?: string[] };

/** The workspace's Principal Agent, and the person's direct message with it (opened on the way in). */
function usePrincipalDm(workspaceId: string) {
  const principal = useApiQuery("getPrincipalAgent", { workspaceId });
  const agentId = principal.data?.id;
  const dm = useApiQuery(
    "createDm",
    { workspaceId, body: { agentId: agentId ?? "" } },
    { enabled: agentId !== undefined, staleTime: Number.POSITIVE_INFINITY },
  );
  return { principal, dm };
}

/** No Principal Agent, or it could not be read: what happened, and a retry when one may help. */
function Unavailable({ error, onRetry }: { error: { status?: number }; onRetry: () => void }) {
  const t = useMessages("chat");
  if (error.status === 404)
    return (
      <div className="chat-start">
        <EmptyState title={t("principal.none")} description={t("principal.noneText")} />
      </div>
    );
  return (
    <div className="chat-start">
      <ScreenError title={t("principal.failed")} error={error} onRetry={onRetry} namespace="chat" />
    </div>
  );
}

export function PrincipalScreen() {
  const { workspaceId } = useRouteParams("principal");
  return <PrincipalStart key={workspaceId} workspaceId={workspaceId} />;
}

/**
 * The start of a conversation with the Principal Agent: its page, and the workspace's home. `title` names
 * the browser tab where the page is not the agent's own.
 */
export function PrincipalStart({ workspaceId, title }: { workspaceId: string; title?: string }) {
  const t = useMessages("chat");
  const { principal, dm } = usePrincipalDm(workspaceId);
  // Every thread with the agent lives in this conversation: its run events light the sidebar's list.
  useChannelSubscription(dm.data?.channelId);
  useDocumentTitle(title ?? principal.data?.name ?? (principal.isError ? t("principal.failed") : undefined));
  // On the agent's own page its name is the page's heading; on the home, the workspace's name is.
  const own = title === undefined;
  if (principal.isError)
    return <Unavailable error={principal.error} onRetry={() => void principal.refetch()} />;
  if (dm.isError)
    return (
      <div className="chat-start">
        <ScreenError
          title={t("dm.failed")}
          error={dm.error}
          onRetry={() => void dm.refetch()}
          namespace="chat"
        />
      </div>
    );
  if (principal.data === undefined || dm.data === undefined)
    return (
      <div className="chat-start" aria-busy="true">
        <Spinner label={t("dm.starting")} />
      </div>
    );
  return (
    <ConversationProvider workspaceId={workspaceId} channelId={dm.data.channelId} member>
      {own && <h1 className="vr-visually-hidden">{principal.data.name}</h1>}
      <StartThread name={principal.data.name} />
    </ConversationProvider>
  );
}

/** The start: a composer that says what to ask, three things to ask, and nothing else. Its message opens a thread. */
function StartThread({ name }: { name: string }) {
  const t = useMessages("chat");
  const common = useMessages("common");
  const describe = useErrorMessage("chat");
  const { workspaceId, channelId } = useConversation();
  const go = useGo();
  const start = useApiMutation("createPrincipalThread", {
    invalidates: () => [
      { method: "listPrincipalThreads", args: { workspaceId } },
      { method: "listActiveRuns", args: { workspaceId } },
    ],
  });
  // What was sent last, to send again as is: the same clientId answers the same thread.
  const [last, setLast] = useState<Start | null>(null);
  const send = (input: Start) => {
    setLast(input);
    start.mutate(
      { workspaceId, body: input },
      { onSuccess: (thread) => void go("principalThread", { workspaceId, threadId: thread.id }) },
    );
  };
  const onSend = (outgoing: Outgoing) =>
    send({
      body: outgoing.body,
      clientId: newClientId(),
      ...(outgoing.files !== undefined && { attachments: outgoing.files.map((file) => file.id) }),
    });
  const starters = [t("principal.start.sector"), t("principal.start.process"), t("principal.start.summary")];
  return (
    <div className="chat chat--principal">
      <div className="chat-start">
        {start.isError && (
          <p className="chat-note chat-note--danger" role="alert">
            {t("principal.startFailed", { error: describe(start.error) })}{" "}
            {last !== null && (
              <Button size="sm" variant="quiet" onClick={() => send(last)}>
                {common("action.retry")}
              </Button>
            )}
          </p>
        )}
        {/* One thread per message: while it starts there is nothing more to send. */}
        {start.isPending || start.isSuccess ? (
          <div className="chat-start__starting">
            <Spinner label={t("principal.starting")} />
          </div>
        ) : (
          <Composer
            quoting={null}
            onClearQuote={noop}
            onSend={onSend}
            onTyping={noop}
            placeholder={t("principal.ask", { name })}
            label={t("principal.hint")}
            draftId={`principal:${channelId}`}
            audience={{ isDm: true }}
            attach={{ workspaceId, channelId }}
            starters={starters}
          />
        )}
      </div>
    </div>
  );
}

export function PrincipalThreadScreen() {
  const { workspaceId, threadId } = useRouteParams("principalThread");
  // Each thread is its own page: what one learned (it is gone) never carries to the next.
  return <PrincipalThread key={`${workspaceId}/${threadId}`} workspaceId={workspaceId} threadId={threadId} />;
}

function PrincipalThread({ workspaceId, threadId }: { workspaceId: string; threadId: string }) {
  const t = useMessages("chat");
  const go = useGo();
  const { principal, dm } = usePrincipalDm(workspaceId);
  const info = useApiQuery("getThread", { workspaceId, threadId });
  const [lost, setLost] = useState(false);
  const onLost = useCallback(() => setLost(true), []);
  const gone = lost || (info.isError && (info.error.status === 404 || info.error.status === 403));
  // A thread of a channel, or of someone else's conversation, is not one with the Principal Agent: nothing
  // of it (its channel, its title) is used before that is known.
  const mine = info.data !== undefined && dm.data !== undefined && info.data.channelId === dm.data.channelId;
  const elsewhere =
    info.data !== undefined && dm.data !== undefined && info.data.channelId !== dm.data.channelId;
  useEffect(() => {
    if (elsewhere) void go("thread", { workspaceId, threadId }, { replace: true });
  }, [elsewhere, go, workspaceId, threadId]);
  useChannelSubscription(mine && !gone ? info.data.channelId : undefined);
  const title = mine ? info.data.title || info.data.openingText || t("thread.untitled") : undefined;
  useDocumentTitle(gone ? t("thread.gone") : title);
  if (principal.isError)
    return <Unavailable error={principal.error} onRetry={() => void principal.refetch()} />;
  if (gone)
    return (
      <div className="chat-start">
        <h1 className="vr-visually-hidden">{principal.data?.name}</h1>
        <EmptyState
          title={t("thread.gone")}
          description={t("thread.goneText")}
          action={
            <AppLink className="app-link" route="principal" params={{ workspaceId }}>
              {t("principal.hint")}
            </AppLink>
          }
        />
      </div>
    );
  const failed = info.isError ? info : dm.isError ? dm : undefined;
  if (failed !== undefined)
    return (
      <div className="chat-start">
        <ScreenError
          title={t("thread.pageFailed")}
          error={failed.error}
          onRetry={() => void failed.refetch()}
          namespace="chat"
        />
      </div>
    );
  if (principal.data === undefined || !mine) return <ScreenLoading />;
  return (
    <ConversationProvider workspaceId={workspaceId} channelId={info.data.channelId} member>
      <h1 className="vr-visually-hidden">{title}</h1>
      <div className="chat chat--principal">
        <div className="chat__main">
          <ThreadPanel rootId={threadId} member onLost={onLost} />
        </div>
      </div>
    </ConversationProvider>
  );
}

/** The sidebar's list of the person's threads with the Principal Agent, newest activity first. */
export function PrincipalThreadList() {
  const { workspaceId } = useRouteParams("home");
  return <PrincipalThreads key={workspaceId} workspaceId={workspaceId} />;
}

function PrincipalThreads({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("chat");
  const common = useMessages("common");
  const client = useVanrClient();
  const queryClient = useQueryClient();
  const threads = useApiQuery(
    "listPrincipalThreads",
    { workspaceId, query: {} },
    { refetchInterval: REFRESH_MS, refetchOnWindowFocus: true },
  );
  // Lit only for a run this person may see: the run events keep this list fresh.
  const runs = useApiQuery("listActiveRuns", { workspaceId }).data ?? [];
  const atWork = new Set(runs.flatMap((run) => (run.threadId === null ? [] : [run.threadId])));
  const listed = new Set((threads.data?.threads ?? []).map((thread) => thread.id));
  // A run that starts or ends in one of them changes its last message and its place in the list.
  const working = [...atWork]
    .filter((id) => listed.has(id))
    .sort()
    .join(" ");
  const readAgain = useCallback(() => {
    void queryClient.invalidateQueries({
      queryKey: prefixKey(client, { method: "listPrincipalThreads", args: { workspaceId } }),
    });
  }, [queryClient, client, workspaceId]);
  const seen = useRef(working);
  useEffect(() => {
    if (seen.current === working) return;
    seen.current = working;
    readAgain();
  }, [working, readAgain]);
  // A thread changed, or one started elsewhere (a routine, another tab) got its first answer and with it a
  // record: either way the list is read again.
  useRealtimeEvent("thread.info_changed", readAgain);
  // A run that ends without a word (stopped early, or answered as a private draft) changes nothing else
  // here, and the list's own `working` would stay lit until the next read.
  const ended = (event: { payload: { threadId?: string | null } }) => {
    const { threadId } = event.payload;
    if (threadId != null && listed.has(threadId)) readAgain();
  };
  useRealtimeEvent("run.stopped", ended);
  useRealtimeEvent("run.completed", ended);
  useRealtimeEvent("run.idle", ended);

  if (threads.isPending)
    return (
      <div className="side__quiet" aria-busy="true">
        <Skeleton />
      </div>
    );
  // No Principal Agent: the page says so, and there is nothing to list or retry.
  if (threads.isError && threads.error.status === 404) return null;
  if (threads.isError)
    return (
      <p className="side__quiet" role="alert">
        {t("principal.threadsFailed")}{" "}
        <button type="button" className="app-link-button" onClick={() => void threads.refetch()}>
          {common("action.retry")}
        </button>
      </p>
    );
  const list = threads.data.threads;
  if (list.length === 0) return <p className="side__quiet">{t("principal.threadsEmpty")}</p>;
  return (
    <ul className="chat-side__list" aria-label={t("principal.threads")}>
      {list.map((thread) => {
        const busy = thread.working || atWork.has(thread.id);
        return (
          <li key={thread.id}>
            <AppLink
              className="side__link chat-side__link"
              route="principalThread"
              params={{ workspaceId, threadId: thread.id }}
              data-working={busy || undefined}
            >
              <span className="chat-side__name">
                {thread.title || thread.openingText || t("thread.untitled")}
              </span>
              {busy && (
                <>
                  <span className="chat-side__working" aria-hidden="true" />
                  <span className="vr-visually-hidden">{t("principal.working")}</span>
                </>
              )}
            </AppLink>
          </li>
        );
      })}
    </ul>
  );
}
