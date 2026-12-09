// What an agent is doing, or did, beside whatever screen is open: where the run stands, its plan, its
// steps with what each tool answered, and the memories it saved. A live run is drawn from its channel's
// list of active runs and the events that follow; once it ends, from the steps it saved.
import { useQueryClient } from "@tanstack/react-query";
import { queryKey, useApiQuery, useRealtime, useVanrClient } from "@vanr/client/react";
import type { Run, WorkingRun } from "@vanr/contract";
import { AgentSigil, Button, FloatingPanel, Icon, Skeleton, StatusBadge, type WorkStatus } from "@vanr/ui";
import { X } from "lucide-react";
import { useEffect, useEffectEvent } from "react";
import { AppLink } from "../app/navigation.tsx";
import { useErrorMessage } from "../app/screens.tsx";
import { useLiveRuns, useTicker } from "../areas/chat/hooks.ts";
import type { LiveRun } from "../areas/chat/live.ts";
import { useDirectory, useMe } from "../areas/control/shared.tsx";
import { useMessages } from "../i18n/react.tsx";
import { onChannelLost, useChannelSubscription } from "../realtime/react.tsx";
import { elapsed, mayStopRun, runBadge, StopRun, useStopRun } from "./RunControls.tsx";
import { RunPlan, RunStepsView, SavedRunSteps } from "./RunStepsView.tsx";

const ENDED = {
  done: { status: "done", label: "run.ended" },
  failed: { status: "failed", label: "run.failed" },
  canceled: { status: "paused", label: "run.canceled" },
} as const satisfies Record<string, { status: WorkStatus; label: string }>;

type PanelProps = {
  workspaceId: string;
  runId: string;
  /** The runs going on now that the person may see, to switch between. */
  working: readonly WorkingRun[];
  onOpen: (runId: string) => void;
  onClose: () => void;
};

export default function FloatingRunPanel({ id, ...props }: PanelProps & { id: string }) {
  const t = useMessages("shell");
  return (
    <FloatingPanel id={id} label={t("run.panel")} onClose={props.onClose} className="run-panel">
      <OpenRun key={props.runId} {...props} />
    </FloatingPanel>
  );
}

function OpenRun(props: PanelProps) {
  const { workspaceId, runId, working } = props;
  const saved = useApiQuery("getRun", { workspaceId, runId });
  // Refused: the run is not there for this person, whatever was read of it before.
  const refused = saved.isError && (saved.error.status === 404 || saved.error.status === 403);
  const listed = refused ? undefined : working.find((run) => run.runId === runId);
  const run = refused ? undefined : saved.data?.run;
  const channelId = listed?.channelId ?? run?.channelId ?? undefined;
  // Followed after the run ends too: losing the channel closes the panel, with all it shows of it.
  useChannelSubscription(channelId);
  const realtime = useRealtime();
  const close = useEffectEvent(props.onClose);
  useEffect(() => {
    if (realtime === null || channelId === undefined) return;
    return onChannelLost(realtime, (lost) => {
      if (lost === channelId) close();
    });
  }, [realtime, channelId]);
  // Refused what it had shown: the person lost it without the connection saying so.
  const queryClient = useQueryClient();
  const client = useVanrClient();
  const lost = refused && saved.data !== undefined;
  useEffect(() => {
    if (!lost) return;
    close();
    queryClient.removeQueries({ queryKey: queryKey(client, "getRun", { workspaceId, runId }) });
  }, [lost, queryClient, client, workspaceId, runId]);
  const over = run !== undefined && run.finishedAt !== null;
  const details = { ...props, listed, run, error: saved.error, retry: () => void saved.refetch() };
  return channelId === undefined || over ? (
    <Details {...details} live={undefined} reading={undefined} check={details.retry} />
  ) : (
    <Followed {...details} channelId={channelId} />
  );
}

type DetailsProps = PanelProps & {
  listed: WorkingRun | undefined;
  run: Run | undefined;
  live: LiveRun | undefined;
  /** The read of what runs in the channel, until it says whether this run is there. */
  reading: { error: unknown; retry: () => void } | undefined;
  error: unknown;
  retry: () => void;
  /** Reads again what is running, after a stop that came too late. */
  check: () => void;
};

/** A run that may still be going: its channel is followed while the panel is open. */
function Followed({
  channelId,
  ...props
}: Omit<DetailsProps, "live" | "reading" | "check"> & { channelId: string }) {
  const { runs, active } = useLiveRuns(props.workspaceId, channelId);
  const live = runs.find((run) => run.runId === props.runId);
  return (
    <Details
      {...props}
      live={live}
      reading={active.isSuccess ? undefined : { error: active.error, retry: () => void active.refetch() }}
      check={() => {
        void active.refetch();
        props.retry();
      }}
    />
  );
}

function Details({
  workspaceId,
  runId,
  working,
  onOpen,
  onClose,
  listed,
  run,
  live,
  reading,
  error,
  retry,
  check,
}: DetailsProps) {
  const t = useMessages("shell");
  const chat = useMessages("chat");
  const common = useMessages("common");
  const describe = useErrorMessage("chat");
  const directory = useDirectory(workspaceId);
  const me = useMe(workspaceId);
  const { stop, stopping } = useStopRun(workspaceId, check);
  const agentId = live?.agentId ?? listed?.agentId ?? run?.agentId;
  const going = live !== undefined ? live.endedAt === null : run?.finishedAt === null;
  const now = useTicker(going, 1000);

  // Not loaded yet, or a sector's own run (no agent): the panel shows no agent's work.
  if (agentId === undefined || agentId === null)
    return (
      <>
        <header className="run-panel__head">
          <span className="run-panel__who" />
          <ClosePanel onClose={onClose} />
        </header>
        {error === null ? (
          <div className="run-panel__body" aria-busy="true">
            <Skeleton shape="block" />
            <Skeleton />
          </div>
        ) : (
          <p className="run-panel__body" role="alert">
            {describe(error)}{" "}
            <button type="button" className="app-link-button" onClick={retry}>
              {common("action.retry")}
            </button>
          </p>
        )}
      </>
    );

  // A sector's own run has no agent to switch to: the switcher lists the agents' runs.
  const agentRuns = working.filter((each): each is WorkingRun & { agentId: string } => each.agentId !== null);
  const name = directory.agentName(agentId);
  const what = listed?.what || run?.what || name;
  const badge =
    going || run === undefined || !(run.status in ENDED)
      ? undefined
      : ENDED[run.status as keyof typeof ENDED];
  const startedAt = live?.startedAt ?? Date.parse(listed?.startedAt ?? run?.createdAt ?? "");
  const time = elapsed((run?.finishedAt == null ? now : Date.parse(run.finishedAt)) - startedAt);
  const channelId = listed?.channelId ?? run?.channelId ?? null;
  const threadId = live?.threadId ?? listed?.threadId ?? run?.threadId ?? null;
  const plan = live?.plan ?? [];
  const planned = plan.filter((step) => step.status !== "canceled");
  const done = planned.filter((step) => step.status === "done").length;
  const mayStop =
    going &&
    mayStopRun(me, { ownerUserId: directory.agentOwner(agentId), initiatedBy: live?.initiatedBy ?? null });

  return (
    <>
      <header className="run-panel__head">
        <AgentSigil agentId={agentId} name="" size="lg" working={going} aria-hidden="true" />
        <div className="run-panel__who">
          <h2 className="run-panel__title">{what}</h2>
          <p className="run-panel__time">
            {name}
            {" · "}
            {time.minutes > 0
              ? chat("run.elapsedLong", time)
              : chat("run.elapsed", { seconds: time.seconds })}
          </p>
        </div>
        <ClosePanel onClose={onClose} />
      </header>
      {agentRuns.length > 1 && (
        <fieldset className="run-panel__runs">
          <legend className="vr-visually-hidden">{t("run.others")}</legend>
          {agentRuns.map((each) => (
            <button
              key={each.runId}
              type="button"
              className="run-panel__run"
              aria-pressed={each.runId === runId}
              onClick={() => onOpen(each.runId)}
            >
              <AgentSigil agentId={each.agentId} name="" size="sm" aria-hidden="true" />
              {directory.agentName(each.agentId)}
            </button>
          ))}
        </fieldset>
      )}
      <div className="run-panel__body">
        <StatusBadge
          className="run-panel__status"
          status={badge?.status ?? runBadge(live?.status ?? run?.status ?? "running").status}
          label={
            badge === undefined
              ? chat(runBadge(live?.status ?? run?.status ?? "running").label)
              : t(badge.label)
          }
        />
        {planned.length > 0 && (
          <section className="run-panel__part">
            <h3 className="run-panel__label">
              {t("run.progress")}
              <span className="run-panel__progress">
                <span aria-hidden="true">{"▪".repeat(done) + "▫".repeat(planned.length - done)} </span>
                {t("run.progressOf", { done, total: planned.length })}
              </span>
            </h3>
            <RunPlan steps={plan} label={chat("run.plan", { agent: name })} />
          </section>
        )}
        <section className="run-panel__part">
          <h3 className="run-panel__label">{t("run.steps")}</h3>
          {live === undefined && reading !== undefined ? (
            reading.error === null ? (
              <Skeleton />
            ) : (
              <p className="chat-note" role="alert">
                {describe(reading.error)}{" "}
                <button type="button" className="app-link-button" onClick={reading.retry}>
                  {common("action.retry")}
                </button>
              </p>
            )
          ) : live === undefined ? (
            <SavedRunSteps workspaceId={workspaceId} runId={runId} />
          ) : live.steps.length > 0 ? (
            <RunStepsView
              steps={live.steps}
              label={chat("run.steps", { agent: name })}
              workspaceId={workspaceId}
              runId={runId}
            />
          ) : (
            <p className="chat-note">{chat("run.thinking", { agent: name })}</p>
          )}
        </section>
        <SavedMemories workspaceId={workspaceId} agentId={agentId} runId={runId} />
      </div>
      {(channelId !== null || mayStop) && (
        <footer className="run-panel__foot">
          {channelId !== null &&
            (threadId === null ? (
              <AppLink className="app-link" route="channel" params={{ workspaceId, channelId }}>
                {t("run.conversation")}
              </AppLink>
            ) : (
              <AppLink className="app-link" route="thread" params={{ workspaceId, threadId }}>
                {t("run.conversation")}
              </AppLink>
            ))}
          {mayStop && <StopRun agent={name} stopping={stopping} onStop={() => stop(runId)} />}
        </footer>
      )}
    </>
  );
}

function ClosePanel({ onClose }: { onClose: () => void }) {
  const t = useMessages("shell");
  return (
    <Button
      variant="ghost"
      size="sm"
      icon={<Icon icon={X} />}
      aria-label={t("run.close")}
      onClick={onClose}
    />
  );
}

/** What the agent wrote down during this run; nothing at all when it wrote nothing. */
function SavedMemories({
  workspaceId,
  agentId,
  runId,
}: {
  workspaceId: string;
  agentId: string;
  runId: string;
}) {
  const t = useMessages("shell");
  const memories = useApiQuery("listAgentMemories", { workspaceId, agentId });
  const saved = (memories.data ?? []).filter((memory) => memory.origin?.runId === runId);
  if (saved.length === 0) return null;
  return (
    <section className="run-panel__part">
      <h3 className="run-panel__label">{t("run.memories")}</h3>
      <ul className="run-panel__memories">
        {saved.map((memory) => (
          <li key={memory.id}>{memory.text}</li>
        ))}
      </ul>
    </section>
  );
}
