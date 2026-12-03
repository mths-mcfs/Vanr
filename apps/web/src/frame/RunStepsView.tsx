// How an agent got to its answer: its plan, the notes it made and the tools it called, each tool with
// what it was asked and what came back, failures marked. Live, the steps come from the run's events; once
// it ended, from the steps the run saved. Everything comes in as props: a conversation and the floating
// run panel draw a run the same way.
import { useApiQuery } from "@vanr/client/react";
import type { RunPlanStep, RunStep } from "@vanr/contract";
import { Icon, Skeleton, Spinner } from "@vanr/ui";
import { ChevronRight, CircleAlert, LoaderCircle, Wrench } from "lucide-react";
import { lazy, Suspense, useId, useState } from "react";
import { BrowserHistory } from "../areas/agents/BrowserHistory.tsx";
import type { LiveStep, StepTerminal } from "../areas/chat/live.ts";
import { useMessages } from "../i18n/react.tsx";

const TerminalView = lazy(() => import("../areas/chat/TerminalView.tsx"));

const PREVIEW = 4000;

const preview = (text: string) => (text.length > PREVIEW ? `${text.slice(0, PREVIEW)}…` : text);

function ToolStep({ step }: { step: Extract<LiveStep, { kind: "tool" }> }) {
  const t = useMessages("chat");
  const [open, setOpen] = useState(false);
  const panel = useId();
  const state = step.running ? t("step.running") : step.isError ? t("step.failed") : t("step.done");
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
          {step.terminal !== null && <CallTerminal terminal={step.terminal} />}
          {step.output !== null ? (
            // With a terminal too: the result carries what the terminal doesn't (the exit code, an error).
            <section aria-label={step.isError ? t("step.error") : t("step.output")}>
              <pre>{preview(step.output)}</pre>
            </section>
          ) : (
            step.terminal === null && (
              <p className="chat-note">{step.running ? t("step.waiting") : t("step.noOutput")}</p>
            )
          )}
        </div>
      )}
    </li>
  );
}

/** The command's terminal, with a note when the start of the output isn't on screen. */
function CallTerminal({ terminal }: { terminal: StepTerminal }) {
  const t = useMessages("chat");
  return (
    <div className="chat-terminal-box">
      {(terminal.from > 0 || terminal.cut) && (
        <p className="chat-note">{terminal.cut ? t("step.terminalCut") : t("step.terminalLate")}</p>
      )}
      <Suspense fallback={<Spinner label={t("step.terminalLoading")} />}>
        <TerminalView terminal={terminal} label={t("step.terminal")} />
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
export function RunStepsView({ steps, label }: { steps: readonly LiveStep[]; label: string }) {
  if (steps.length === 0) return null;
  return (
    <ol className="chat-steps" aria-label={label}>
      {steps.map((step) =>
        step.kind === "note" ? (
          <li key={step.key} className="chat-step chat-step--note">
            {step.text}
          </li>
        ) : (
          <ToolStep key={step.key} step={step} />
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
