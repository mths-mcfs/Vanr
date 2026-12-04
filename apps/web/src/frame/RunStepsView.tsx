// How an agent got to its answer: its plan, the notes it made and the tools it called, each tool with
// what it was asked and what came back, failures marked. Live, the steps come from the run's events; once
// it ended, from the steps the run saved. Everything comes in as props: a conversation and the floating
// run panel draw a run the same way.
import "../styles/terminal.css";
import { ApiError } from "@vanr/client";
import { useApiQuery, useVanrClient } from "@vanr/client/react";
import type { RunPlanStep, RunStep } from "@vanr/contract";
import { Button, Icon, Skeleton, Spinner } from "@vanr/ui";
import { ChevronRight, CircleAlert, Keyboard, LoaderCircle, Wrench } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useId, useRef, useState } from "react";
import { BrowserHistory } from "../areas/agents/BrowserHistory.tsx";
import type { LiveStep, StepTerminal } from "../areas/chat/live.ts";
import { useMessages } from "../i18n/react.tsx";

const TerminalView = lazy(() => import("../areas/chat/TerminalView.tsx"));

const PREVIEW = 4000;
const TERMINAL_POLL_MS = 3000;
const EMPTY_TERMINAL: StepTerminal = { text: "", end: 0, from: 0, cut: false };

const preview = (text: string) => (text.length > PREVIEW ? `${text.slice(0, PREVIEW)}…` : text);

function ToolStep({
  step,
  workspaceId,
  runId,
}: {
  step: Extract<LiveStep, { kind: "tool" }>;
  workspaceId?: string;
  runId?: string;
}) {
  const t = useMessages("chat");
  const [open, setOpen] = useState(false);
  const panel = useId();
  const state = step.running ? t("step.running") : step.isError ? t("step.failed") : t("step.done");
  const probeInteractive =
    open &&
    step.running &&
    step.terminal === null &&
    step.tool === "execute_code" &&
    workspaceId !== undefined &&
    runId !== undefined;
  const probed = useApiQuery(
    "getRunTerminal",
    { workspaceId: workspaceId ?? "", runId: runId ?? "" },
    { enabled: probeInteractive, retry: false, refetchInterval: TERMINAL_POLL_MS },
  );
  const activeTerminal = step.terminal ?? (probed.data?.interactive ? EMPTY_TERMINAL : null);
  return (
    <li className="chat-step chat-step--tool" data-error={step.isError || undefined}>
      <button
        type="button"
        className="chat-step__toggle"
        aria-expanded={open}
        aria-controls={panel}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon icon={ChevronRight} size="sm" className="chat-step__chevron" />
        <Icon icon={step.running ? LoaderCircle : step.isError ? CircleAlert : Wrench} size="sm" />
        <span className="chat-step__tool">{step.tool}</span>
        {step.detail !== null && step.detail !== "" && (
          <span className="chat-step__detail">{step.detail}</span>
        )}
        <span className="vr-visually-hidden">{state}</span>
      </button>
      {open && (
        <div className="chat-step__out" id={panel}>
          {step.input !== null && (
            <section aria-label={t("step.input")}>
              <pre>{preview(step.input)}</pre>
            </section>
          )}
          {activeTerminal !== null && (
            <CallTerminal
              terminal={activeTerminal}
              running={step.running}
              workspaceId={workspaceId}
              runId={runId}
            />
          )}
          {step.output !== null ? (
            // With a terminal too: the result carries what the terminal doesn't (the exit code, an error).
            <section aria-label={step.isError ? t("step.error") : t("step.output")}>
              <pre>{preview(step.output)}</pre>
            </section>
          ) : (
            activeTerminal === null && (
              <p className="chat-note">{step.running ? t("step.waiting") : t("step.noOutput")}</p>
            )
          )}
        </div>
      )}
    </li>
  );
}

/** The command's terminal, with optional interactive keyboard takeover while the step runs. */
function CallTerminal({
  terminal,
  running = false,
  workspaceId,
  runId,
}: {
  terminal: StepTerminal;
  running?: boolean;
  workspaceId?: string;
  runId?: string;
}) {
  const t = useMessages("chat");
  const shell = useMessages("shell");
  const client = useVanrClient();
  const canQuery = running && workspaceId !== undefined && runId !== undefined;
  const status = useApiQuery(
    "getRunTerminal",
    { workspaceId: workspaceId ?? "", runId: runId ?? "" },
    { enabled: canQuery, retry: false, refetchInterval: TERMINAL_POLL_MS },
  );
  const [takenOver, setTakenOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [endedNotice, setEndedNotice] = useState(false);
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  /** Whether THIS tab explicitly acquired takeover (prevents a second tab from auto-enabling stdin or releasing). */
  const ownedByTabRef = useRef(false);
  const mountedRef = useRef(true);
  const busyRef = useRef(false);
  /** Serializes multi-chunk pastes so chunks > 4 KB reach the runner in strict FIFO order. */
  const inputQueueRef = useRef<Promise<void>>(Promise.resolve());
  busyRef.current = busy;

  const fallbackToReadOnly = useCallback((showNotice: boolean) => {
    if (ownedByTabRef.current && showNotice && mountedRef.current) setEndedNotice(true);
    ownedByTabRef.current = false;
    if (mountedRef.current) {
      setTakenOver(false);
      setExpiresAt(null);
    }
  }, []);

  // Sync with polled server state: drop back to read-only if the PTY ended or lease expired.
  // Never auto-enable keyboard input in a tab that did not locally acquire takeover.
  useEffect(() => {
    if (!canQuery) {
      fallbackToReadOnly(false);
      return;
    }
    const data = status.data;
    if (!data) return;
    if (!data.interactive) {
      fallbackToReadOnly(true);
      return;
    }
    if (!ownedByTabRef.current) return;
    if (data.heldByMe) {
      setExpiresAt(data.expiresAt);
      setEndedNotice(false);
    } else if (!busyRef.current) {
      fallbackToReadOnly(true);
    }
  }, [canQuery, status.data, fallbackToReadOnly]);

  // Re-check right when the controller lease is scheduled to expire.
  useEffect(() => {
    if (!takenOver || !expiresAt || !canQuery) return;
    const ms = Math.max(0, Date.parse(expiresAt) - Date.now());
    const timer = setTimeout(() => {
      void status.refetch();
    }, ms + 50);
    return () => clearTimeout(timer);
  }, [takenOver, expiresAt, canQuery, status]);

  // Release control cleanly on unmount only if this tab owns the lease.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (!workspaceId || !runId || !ownedByTabRef.current) return;
      ownedByTabRef.current = false;
      void client.api
        .takeoverRunTerminal({ workspaceId, runId, body: { action: "release" } })
        .catch(() => {});
    };
  }, [client, workspaceId, runId]);

  const acquire = useCallback(async () => {
    if (!workspaceId || !runId || busyRef.current) return;
    setBusy(true);
    setEndedNotice(false);
    try {
      const next = await client.api.takeoverRunTerminal({
        workspaceId,
        runId,
        body: { action: "acquire" },
      });
      // If unmounted while acquire was in-flight, release the lease immediately instead of leaking it.
      if (!mountedRef.current) {
        if (next.heldByMe) {
          void client.api
            .takeoverRunTerminal({ workspaceId, runId, body: { action: "release" } })
            .catch(() => {});
        }
        return;
      }
      const active = next.interactive && next.heldByMe;
      ownedByTabRef.current = active;
      setTakenOver(active);
      setExpiresAt(active ? next.expiresAt : null);
      void status.refetch();
    } catch (err) {
      if (mountedRef.current && err instanceof ApiError && (err.status === 409 || err.status === 403)) {
        fallbackToReadOnly(true);
        void status.refetch();
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [client, workspaceId, runId, status, fallbackToReadOnly]);

  const release = useCallback(async () => {
    if (!workspaceId || !runId || busyRef.current) return;
    setBusy(true);
    try {
      await client.api.takeoverRunTerminal({ workspaceId, runId, body: { action: "release" } });
    } catch {
      // Best-effort release: always return the local view to read-only.
    } finally {
      ownedByTabRef.current = false;
      if (mountedRef.current) {
        setTakenOver(false);
        setExpiresAt(null);
        setBusy(false);
        void status.refetch();
      }
    }
  }, [client, workspaceId, runId, status]);

  const sendInput = useCallback(
    (data: string) => {
      if (!workspaceId || !runId || !ownedByTabRef.current) return;
      inputQueueRef.current = inputQueueRef.current.then(async () => {
        if (!ownedByTabRef.current || !mountedRef.current) return;
        try {
          const res = await client.api.sendRunTerminalInput({ workspaceId, runId, body: { data } });
          if (mountedRef.current) setExpiresAt(res.expiresAt);
        } catch (err) {
          if (err instanceof ApiError && (err.status === 409 || err.status === 403)) {
            fallbackToReadOnly(true);
            void status.refetch();
          }
        }
      });
    },
    [client, workspaceId, runId, status, fallbackToReadOnly],
  );

  const sendResize = useCallback(
    (cols: number, rows: number) => {
      if (!workspaceId || !runId || !ownedByTabRef.current) return;
      void client.api
        .resizeRunTerminal({ workspaceId, runId, body: { cols, rows } })
        .then((res) => {
          if (mountedRef.current) setExpiresAt(res.expiresAt);
        })
        .catch((err) => {
          if (err instanceof ApiError && (err.status === 409 || err.status === 403)) {
            fallbackToReadOnly(true);
            void status.refetch();
          }
        });
    },
    [client, workspaceId, runId, status, fallbackToReadOnly],
  );

  const data = status.data;
  const interactiveReady = canQuery && data?.interactive === true;
  const heldByOther = interactiveReady && data.controllerUserId !== null && !data.heldByMe;
  const showControls = interactiveReady && (takenOver || data.canTakeover || heldByOther);

  return (
    <div className="chat-terminal-box">
      {(terminal.from > 0 || terminal.cut) && (
        <p className="chat-note">{terminal.cut ? t("step.terminalCut") : t("step.terminalLate")}</p>
      )}
      {showControls && (
        <div className="terminal-takeover__bar">
          {takenOver ? (
            <>
              <span className="terminal-takeover__status" role="status">
                {shell("terminal.active")}
              </span>
              <Button
                variant="secondary"
                size="sm"
                icon={<Icon icon={Keyboard} size="sm" />}
                disabled={busy}
                onClick={() => void release()}
              >
                {shell("terminal.release")}
              </Button>
            </>
          ) : heldByOther ? (
            <p className="terminal-takeover__note">{shell("terminal.busy")}</p>
          ) : (
            <Button
              variant="secondary"
              size="sm"
              icon={<Icon icon={Keyboard} size="sm" />}
              disabled={busy}
              onClick={() => void acquire()}
            >
              {shell("terminal.takeover")}
            </Button>
          )}
        </div>
      )}
      {endedNotice && !takenOver && (
        <p className="terminal-takeover__note" role="status">
          {shell("terminal.ended")}
        </p>
      )}
      <Suspense fallback={<Spinner label={t("step.terminalLoading")} />}>
        <TerminalView
          terminal={terminal}
          label={t("step.terminal")}
          interactive={takenOver && interactiveReady}
          onInput={sendInput}
          onResize={sendResize}
          onEscape={() => void release()}
        />
      </Suspense>
    </div>
  );
}

/** The agent's short plan: each step with where it stands, the current one marked. */
export function RunPlan({ steps, label }: { steps: readonly RunPlanStep[]; label: string }) {
  const t = useMessages("chat");
  if (steps.length === 0) return null;
  return (
    <ol className="chat-plan" aria-label={label}>
      {steps.map((step, index) => (
        <li
          // biome-ignore lint/suspicious/noArrayIndexKey: a plan is replaced whole; its steps have no id.
          key={index}
          className="chat-plan__step"
          data-status={step.status}
          aria-current={step.status === "in_progress" ? "step" : undefined}
        >
          <span className="vr-visually-hidden">{t(`plan.${step.status}`)}</span>
          {step.text}
        </li>
      ))}
    </ol>
  );
}

/** The steps of a run, live or saved (`stepsOf`). */
export function RunStepsView({
  steps,
  label,
  workspaceId,
  runId,
}: {
  steps: readonly LiveStep[];
  label: string;
  workspaceId?: string;
  runId?: string;
}) {
  if (steps.length === 0) return null;
  return (
    <ol className="chat-steps" aria-label={label}>
      {steps.map((step) =>
        step.kind === "note" ? (
          <li key={step.key} className="chat-step chat-step--note">
            {step.text}
          </li>
        ) : (
          <ToolStep key={step.key} step={step} workspaceId={workspaceId} runId={runId} />
        ),
      )}
    </ol>
  );
}

/** The saved steps of a run in the shape the live ones have. */
export function stepsOf(saved: readonly RunStep[]): LiveStep[] {
  const out: LiveStep[] = [];
  for (const step of saved) {
    const { data } = step;
    if (step.kind === "tool_call") {
      if (data.commentary !== undefined && data.commentary !== "")
        out.push({ kind: "note", key: `note-${step.seq}`, text: data.commentary });
      out.push({
        kind: "tool",
        key: data.toolUseId ?? `tool-${step.seq}`,
        tool: data.name ?? "",
        detail: null,
        input: data.input === undefined ? null : JSON.stringify(data.input, null, 2),
        output: null,
        isError: false,
        running: false,
        terminal: null,
      });
    } else if (step.kind === "tool_result") {
      const index = out.findIndex((entry) => entry.kind === "tool" && entry.key === data.toolUseId);
      const call = out[index];
      if (call?.kind === "tool")
        out[index] = {
          ...call,
          output: data.content ?? "",
          isError: data.isError === true,
          terminal:
            data.terminal === undefined
              ? null
              : { text: data.terminal, end: data.terminal.length, from: 0, cut: data.terminalCut === true },
        };
    }
  }
  return out;
}

/** What an ended run did, read from the server, with its browser history when it browsed. */
export function SavedRunSteps({ workspaceId, runId }: { workspaceId: string; runId: string }) {
  const t = useMessages("chat");
  const common = useMessages("common");
  const run = useApiQuery("getRun", { workspaceId, runId });
  if (run.isPending)
    return (
      <div aria-busy="true">
        <span className="vr-visually-hidden" role="status">
          {common("state.loading")}
        </span>
        <Skeleton />
      </div>
    );
  if (run.isError)
    return (
      <p className="chat-note chat-note--danger" role="alert">
        {t("steps.failed")}{" "}
        <button type="button" className="app-link-button" onClick={() => void run.refetch()}>
          {common("action.retry")}
        </button>
      </p>
    );
  const steps = stepsOf(run.data.steps);
  if (steps.length === 0) return <p className="chat-note">{t("steps.none")}</p>;
  const browsed = run.data.steps.some((step) => step.data.name?.startsWith("browser_"));
  return (
    <>
      <RunStepsView steps={steps} label={t("steps.label")} />
      {browsed && <BrowserHistory workspaceId={workspaceId} agentId={run.data.run.agentId} runId={runId} />}
    </>
  );
}
