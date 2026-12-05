// The agents at work in this conversation, in one card with a row each. A row says who it is, where the
// run stands, what it does now and how far its plan is; pressed, it shows the latest steps, and from there
// the run panel shows everything. The answer streams under its row. Whoever may stop a run gets a stop
// button (and two quick Escapes stop the latest one they may stop); a run that went quiet offers to check
// on it.
import { useApiQuery } from "@vanr/client/react";
import { plainTerminal } from "@vanr/engine/terminal";
import { AgentSigil, Icon, StatusBadge } from "@vanr/ui";
import { ChevronRight } from "lucide-react";
import { type RefObject, useEffect, useId, useMemo, useRef, useState } from "react";
import { elapsed, runBadge, StopRun, useStopRun } from "../../frame/RunControls.tsx";
import { RunPlan, RunStepsView } from "../../frame/RunStepsView.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useClock } from "../../platform/clock.tsx";
import { useConversation } from "./context.tsx";
import { isQuiet, type LiveRun, type LiveStep } from "./live.ts";
import { ChatApproval } from "./Message.tsx";
import { RunDetails } from "./Steps.tsx";
import { ToolOutputCards } from "./ToolCards.tsx";

/** The preview is the end of the run: this many steps, and this many lines of a command's output. */
const PREVIEW_STEPS = 5;
const TAIL_LINES = 6;
/** Enough of a transcript for the lines above, with their colors and progress bars. */
const TAIL_CHARS = 4000;

/** What the agent does now: the tool that is running, else its last step. */
const currentStep = (steps: readonly LiveStep[]) =>
  steps.findLast((step) => step.kind === "tool" && step.running) ?? steps.at(-1);

/** The last lines a command printed, as plain text. */
export function terminalTail(raw: string): string {
  return plainTerminal(raw.slice(-TAIL_CHARS)).trimEnd().split("\n").slice(-TAIL_LINES).join("\n");
}

/** How far the plan is, a block a step; nothing without a plan. */
function Progress({ plan }: { plan: LiveRun["plan"] }) {
  const t = useMessages("shell");
  const steps = (plan ?? []).filter((step) => step.status !== "canceled");
  if (steps.length === 0) return null;
  const done = steps.filter((step) => step.status === "done").length;
  return (
    <span className="chat-live__progress">
      <span aria-hidden="true">{"▪".repeat(done) + "▫".repeat(steps.length - done)}</span>
      {t("run.progressOf", { done, total: steps.length })}
    </span>
  );
}

/** The run's plan, its latest steps and what the running command last printed. */
function Preview({ run, id, name }: { run: LiveRun; id: string; name: string }) {
  const t = useMessages("chat");
  const earlier = run.steps.length - PREVIEW_STEPS;
  const now = currentStep(run.steps);
  const tail = now?.kind === "tool" && now.running ? terminalTail(now.terminal?.text ?? "") : "";
  return (
    <div className="chat-run-preview" id={id}>
      {run.plan !== null && <RunPlan steps={run.plan} label={t("run.plan", { agent: name })} />}
      {earlier > 0 && <p className="chat-note">{t("run.earlier", { count: earlier })}</p>}
      <RunStepsView steps={run.steps.slice(-PREVIEW_STEPS)} label={t("run.steps", { agent: name })} />
      {run.steps.length === 0 && <p className="chat-note">{t("run.noSteps")}</p>}
      {tail !== "" && (
        <section className="chat-run-preview__tail" aria-label={t("step.terminal")}>
          <pre>{tail}</pre>
        </section>
      )}
      <RunDetails runId={run.runId} />
    </div>
  );
}

/** Inline approval cards for a live run currently paused for approval (deduped against message cards). */
function LiveRunApprovals({
  runId,
  shownApprovalIds,
}: {
  runId: string;
  shownApprovalIds: ReadonlySet<string> | undefined;
}) {
  const t = useMessages("chat");
  const common = useMessages("common");
  const { workspaceId } = useConversation();
  const pending = useApiQuery("listApprovals", { workspaceId, query: { status: "pending" } });
  const [seenIds, setSeenIds] = useState<string[]>([]);
  const matchedIds = useMemo(
    () =>
      (pending.data ?? [])
        .filter((approval) => approval.runId === runId && shownApprovalIds?.has(approval.id) !== true)
        .map((approval) => approval.id),
    [pending.data, runId, shownApprovalIds],
  );

  useEffect(() => {
    if (matchedIds.length === 0) return;
    setSeenIds((current) => {
      const missing = matchedIds.filter((id) => !current.includes(id));
      return missing.length === 0 ? current : [...current, ...missing];
    });
  }, [matchedIds]);

  const ids = useMemo(() => {
    const combined = [...new Set([...seenIds, ...matchedIds])];
    return shownApprovalIds === undefined ? combined : combined.filter((id) => !shownApprovalIds.has(id));
  }, [seenIds, matchedIds, shownApprovalIds]);

  if (ids.length === 0) {
    if (!pending.isError) return null;
    return (
      <section className="chat-live__approvals" aria-label={t("run.approval")}>
        <p className="chat-note chat-note--danger">
          {t("card.approvalFailed")}{" "}
          <button type="button" className="app-link-button" onClick={() => void pending.refetch()}>
            {common("action.retry")}
          </button>
        </p>
      </section>
    );
  }
  return (
    <section className="chat-live__approvals" aria-label={t("run.approval")}>
      {ids.map((approvalId) => (
        <ChatApproval key={approvalId} approvalId={approvalId} />
      ))}
    </section>
  );
}

function LiveRunView({
  run,
  now,
  onCheck,
  stop,
  stopping,
  shownApprovalIds,
}: {
  run: LiveRun;
  now: number;
  onCheck: () => void;
  stop: (runId: string) => void;
  stopping: boolean;
  shownApprovalIds: ReadonlySet<string> | undefined;
}) {
  const t = useMessages("chat");
  const { directory, mayStop } = useConversation();
  const [open, setOpen] = useState(false);
  const preview = useId();
  const name = directory.agentName(run.agentId);
  const time = elapsed(now - run.startedAt);
  const ended = run.endedAt !== null;
  const waitingApproval = !ended && run.status === "paused_for_approval";
  const step = currentStep(run.steps);
  return (
    <section
      className="chat-live"
      aria-label={t("run.label", { agent: name })}
      data-ended={ended || undefined}
      data-open={open || undefined}
      data-waiting={waitingApproval || undefined}
    >
      <header className="chat-live__head">
        <button
          type="button"
          className="chat-live__toggle"
          aria-expanded={open}
          aria-controls={preview}
          onClick={() => setOpen((value) => !value)}
        >
          <AgentSigil agentId={run.agentId} name="" size="sm" working={!ended} aria-hidden="true" />
          <span className="chat-message__author">{name}</span>
          <StatusBadge
            status={ended ? "done" : runBadge(run.status).status}
            label={ended ? t("run.done") : t(runBadge(run.status).label)}
          />
          <span className="chat-live__now">
            {step?.kind === "tool" ? (
              <>
                <span className="chat-step__tool">{step.tool}</span> {step.detail}
              </>
            ) : (
              step?.text
            )}
          </span>
          <Progress plan={run.plan} />
          <Icon icon={ChevronRight} size="sm" className="chat-step__chevron" />
        </button>
        <span className="chat-message__time">
          {time.minutes > 0 ? t("run.elapsedLong", time) : t("run.elapsed", { seconds: time.seconds })}
        </span>
        {!ended && mayStop(run.agentId, run.initiatedBy) && (
          <StopRun agent={name} stopping={stopping} onStop={() => stop(run.runId)} />
        )}
      </header>
      {open && <Preview run={run} id={preview} name={name} />}
      {waitingApproval && <LiveRunApprovals runId={run.runId} shownApprovalIds={shownApprovalIds} />}
      <ToolOutputCards steps={run.steps} />
      {run.consulting !== null && !ended && (
        <p className="chat-note" role="status">
          {t("run.asking", { agent: directory.agentName(run.consulting) })}
        </p>
      )}
      {run.text !== "" ? (
        <p className="chat-live__text" data-testid="run-text">
          {run.text}
          {!ended && <span className="chat-live__caret" aria-hidden="true" />}
        </p>
      ) : (
        !ended && run.steps.length === 0 && <p className="chat-note">{t("run.thinking", { agent: name })}</p>
      )}
      {isQuiet(run, now) && (
        <p className="chat-note" role="status">
          {t("run.silent", { agent: name })}{" "}
          <button type="button" className="app-link-button" onClick={onCheck}>
            {t("run.check")}
          </button>
        </p>
      )}
    </section>
  );
}

/** Stops the latest run the person may stop when Escape is pressed twice quickly inside `scope`. */
function useDoubleEscape(
  scope: RefObject<HTMLElement | null>,
  target: () => string | undefined,
  stop: (runId: string) => void,
) {
  const clock = useClock();
  const last = useRef(Number.NEGATIVE_INFINITY);
  const latest = useRef(target);
  latest.current = target;
  useEffect(() => {
    const element = scope.current;
    if (element === null) return;
    const onKey = (event: KeyboardEvent) => {
      // A held key repeats: only two separate presses stop a run.
      if (event.key !== "Escape" || event.defaultPrevented || event.repeat) return;
      const now = clock.now();
      if (now - last.current < 600) {
        last.current = Number.NEGATIVE_INFINITY;
        const runId = latest.current();
        if (runId !== undefined) stop(runId);
      } else last.current = now;
    };
    element.addEventListener("keydown", onKey);
    return () => element.removeEventListener("keydown", onKey);
  }, [scope, clock, stop]);
}

export function LiveRuns({
  runs,
  now,
  onCheck,
  scope,
  thread = null,
  shownApprovalIds,
}: {
  runs: readonly LiveRun[];
  now: number;
  onCheck: () => void;
  /** Where two quick Escapes stop a run: the conversation. */
  scope: RefObject<HTMLElement | null>;
  /** The thread shown, or null for the conversation itself. */
  thread?: string | null;
  /** Approvals already rendered by messages in this view, so live runs don't duplicate them. */
  shownApprovalIds?: ReadonlySet<string>;
}) {
  const t = useMessages("chat");
  const { workspaceId, directory, mayStop } = useConversation();
  const { stop, stopping } = useStopRun(workspaceId, onCheck);
  const here = runs.filter((run) => run.threadId === thread);
  const elsewhere =
    thread === null ? runs.filter((run) => run.threadId !== null && run.endedAt === null) : [];
  useDoubleEscape(
    scope,
    () =>
      [...here].reverse().find((run) => run.endedAt === null && mayStop(run.agentId, run.initiatedBy))?.runId,
    stop,
  );
  if (here.length === 0 && elsewhere.length === 0) return null;
  return (
    <div className="chat-live-list">
      {here.length > 0 && (
        <div className="chat-live-card">
          {here.map((run) => (
            <LiveRunView
              key={run.runId}
              run={run}
              now={now}
              onCheck={onCheck}
              stop={stop}
              stopping={stopping}
              shownApprovalIds={shownApprovalIds}
            />
          ))}
        </div>
      )}
      {elsewhere.length > 0 && (
        <p className="chat-note">
          {t("run.inThread", {
            agents: [...new Set(elsewhere.map((run) => directory.agentName(run.agentId)))].join(", "),
          })}
        </p>
      )}
    </div>
  );
}
