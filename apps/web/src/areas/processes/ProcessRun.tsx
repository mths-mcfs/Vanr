// One run of a process, as groups of rows: who or what started it and where it stands, each step in order with
// what it did and how long it took, the question a waiting step asks (answered here), and what the run produced.
// The raw input, output and log open in a drawer from the "more" menu. A lead of the run's sector or a workspace
// admin may cancel a run that has not ended, ask a paused one to go on, and run an ended one again.
import { type KeyPrefix, useApiMutation, useApiQuery } from "@vanr/client/react";
import type { DecisionItem, ProcessRun, ProcessRunStep } from "@vanr/contract";
import {
  Button,
  ConfirmDialog,
  Drawer,
  DrawerClose,
  DrawerContent,
  Group,
  GroupActions,
  Icon,
  IdentityRow,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  Row,
  Screen,
  SECTOR_TONES,
  type SectorTone,
  Ticker,
  Tile,
} from "@vanr/ui";
import { Ellipsis, Scale, Workflow } from "lucide-react";
import { type ReactElement, useMemo, useState } from "react";
import { AppLink, useGo, useRouteParams } from "../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../app/screens.tsx";
import { useLocale, useMessages } from "../../i18n/react.tsx";
import { useClock } from "../../platform/clock.tsx";
import { JsonView, runOpen, useDuration, useManagedSectors, useOutcome } from "./shared.tsx";
import { type ProcessStep, readSpec, STEP_KINDS } from "./spec.ts";

export function ProcessRunScreen() {
  const { workspaceId, processId, runId } = useRouteParams("processRun");
  return (
    <RunView key={`${workspaceId}/${runId}`} workspaceId={workspaceId} processId={processId} runId={runId} />
  );
}

/** What the drawer shows: the run's raw input, output or log, or one step's full record. */
type Opened = { kind: "input" } | { kind: "output" } | { kind: "log" } | { kind: "step"; id: string };

type Ids = { workspaceId: string; processId: string; runId: string };

function RunView({ workspaceId, processId, runId }: Ids) {
  const t = useMessages("processes");
  const common = useMessages("common");
  const outcome = useOutcome(workspaceId, processId);
  const go = useGo();
  const args = { workspaceId, processId, runId };
  const process = useApiQuery("getProcess", { workspaceId, processId });
  const query = useApiQuery("getProcessRun", args);
  const steps = useApiQuery("listProcessRunSteps", args);
  const run = query.data;
  const version = useApiQuery(
    "getProcessVersion",
    { workspaceId, processId, n: String(run?.version ?? 0) },
    { enabled: run !== undefined },
  );
  const reads = (): KeyPrefix[] => [
    { method: "getProcessRun", args },
    { method: "listProcessRunSteps", args },
    { method: "listProcessRuns", args: { workspaceId, processId } },
  ];
  const cancel = useApiMutation("cancelProcessRun", { invalidates: reads });
  const resume = useApiMutation("resumeProcessRun", { invalidates: reads });
  const again = useApiMutation("startProcessRun", {
    invalidates: () => [{ method: "listProcessRuns", args: { workspaceId, processId } }],
  });
  const [canceling, setCanceling] = useState(false);
  const [opened, setOpened] = useState<Opened | null>(null);
  const access = useManagedSectors(workspaceId, run === undefined ? [] : [run.sectorId]);
  const titles = useMemo(() => {
    const spec = version.data === undefined ? null : readSpec(version.data.spec);
    return new Map((spec?.steps ?? []).map((step) => [step.id, step]));
  }, [version.data]);
  useDocumentTitle(process.data?.name ?? t("run.name", { id: runId }));

  if (query.isPending) return <ScreenLoading />;
  if (run === undefined)
    return (
      <Screen width="narrow" className="process-run">
        {/* The screen's subject could not be read: its heading names the run, for the outline. */}
        <h1 className="vr-visually-hidden">{t("run.name", { id: runId })}</h1>
        <ScreenError
          title={t("run.failed")}
          error={query.error}
          onRetry={() => void query.refetch()}
          namespace="processes"
        />
      </Screen>
    );

  const manage = access.manages(run.sectorId);
  const ended = !runOpen(run.status);
  const runnable =
    manage && process.data !== undefined && process.data.status === "active" && process.data.version !== null;
  const list = steps.data ?? [];
  const stepOf = (id: string) => titles.get(id);
  const name = process.data?.name ?? t("run.name", { id: run.id });
  const openStep = list.find((step) => opened?.kind === "step" && step.id === opened.id);

  const runAgain = () =>
    again.mutate(
      { workspaceId, processId, body: { input: run.input, mode: run.mode } },
      {
        onSuccess: (result) => {
          outcome.done(t("run.again.done"));
          void go("processRun", { workspaceId, processId, runId: result.run.id });
        },
        onError: outcome.failed,
      },
    );

  const primary =
    manage && run.status === "paused" ? (
      <Button
        variant="primary"
        loading={resume.isPending}
        onClick={() =>
          resume.mutate(args, {
            onSuccess: () => outcome.done(t("run.resumed")),
            onError: outcome.failed,
          })
        }
      >
        {t("run.resume")}
      </Button>
    ) : ended && runnable ? (
      <Button variant="primary" loading={again.isPending} onClick={runAgain}>
        {t("run.again")}
      </Button>
    ) : null;

  return (
    <Screen width="narrow" className="process-run">
      <div className="process-run__bar">
        {primary}
        <Menu>
          <MenuTrigger asChild>
            <Button variant="quiet" icon={<Icon icon={Ellipsis} />} aria-label={t("run.more")} />
          </MenuTrigger>
          <MenuContent align="end">
            <MenuItem onSelect={() => setOpened({ kind: "input" })}>{t("run.input")}</MenuItem>
            {run.output !== null && (
              <MenuItem onSelect={() => setOpened({ kind: "output" })}>{t("run.output")}</MenuItem>
            )}
            <MenuItem onSelect={() => setOpened({ kind: "log" })}>{t("run.log")}</MenuItem>
            {manage && !ended && (
              <>
                <MenuSeparator />
                <MenuItem tone="danger" onSelect={() => setCanceling(true)}>
                  {t("run.cancel")}
                </MenuItem>
              </>
            )}
          </MenuContent>
        </Menu>
      </div>

      <Group>
        <IdentityRow
          tile={<Tile tone={sectorTone(run.sectorId)} icon={Workflow} />}
          name={name}
          nameAs="h1"
          description={<StartedSentence workspaceId={workspaceId} run={run} />}
          value={<RunState run={run} />}
          valueTone={waitsForPerson(run) ? "decision" : "muted"}
          link={<AppLink route="process" params={{ workspaceId, processId }} aria-label={name} />}
        />
        {run.error !== null && !list.some((step) => step.error === run.error) && (
          <Row kind="property" title={t("run.whyFailed")} value={run.error} className="process-run__why" />
        )}
        <Row kind="property" title={t("run.version")} value={run.version} />
        <Row
          kind="property"
          title={t("run.cost")}
          value={t("run.costValue", { cost: run.costUsd.toFixed(4) })}
        />
      </Group>

      <Steps
        workspaceId={workspaceId}
        run={run}
        steps={steps}
        stepOf={stepOf}
        manage={manage}
        onOpen={(id) => setOpened({ kind: "step", id })}
      />

      <FanOutBreakdowns steps={list} stepOf={stepOf} />

      {run.wouldDo !== null ? (
        <WouldWrite writes={run.wouldDo} />
      ) : (
        <Produced workspaceId={workspaceId} steps={list} stepOf={stepOf} />
      )}

      <Drawer open={opened !== null} onOpenChange={(open) => !open && setOpened(null)}>
        {opened !== null && (
          <DrawerContent
            side="right"
            variant="floating"
            className="process-run__drawer"
            title={
              opened.kind === "step"
                ? t("run.step.drawer", { step: stepName(openStep, stepOf) })
                : t(`run.${opened.kind}`)
            }
          >
            <div className="process-run__drawer-head">
              <h2 className="process-run__drawer-title">
                {opened.kind === "step"
                  ? t("run.step.drawer", { step: stepName(openStep, stepOf) })
                  : t(`run.${opened.kind}`)}
              </h2>
              <DrawerClose asChild>
                <Button variant="quiet" size="sm">
                  {common("action.close")}
                </Button>
              </DrawerClose>
            </div>
            {opened.kind === "input" && <JsonView value={run.input} label={t("run.input")} />}
            {opened.kind === "output" && (
              <JsonView value={stripInternal(run.output)} label={t("run.output")} />
            )}
            {opened.kind === "log" && (
              <JsonView
                value={{
                  error: run.error,
                  errorCode: run.errorCode,
                  steps: list.map((step) => ({ ...step, output: stripInternal(step.output) })),
                }}
                label={t("run.log")}
              />
            )}
            {opened.kind === "step" && openStep !== undefined && (
              <StepRecord workspaceId={workspaceId} step={openStep} name={stepName(openStep, stepOf)} />
            )}
          </DrawerContent>
        )}
      </Drawer>

      <ConfirmDialog
        open={canceling}
        onOpenChange={setCanceling}
        tone="danger"
        title={t("run.cancel.title")}
        description={t("run.cancel.body")}
        confirmLabel={t("run.cancel")}
        cancelLabel={common("action.cancel")}
        confirming={cancel.isPending}
        onConfirm={() =>
          cancel.mutate(args, {
            onSuccess: () => {
              outcome.done(t("run.canceled"));
              setCanceling(false);
            },
            onError: (error) => {
              outcome.failed(error);
              setCanceling(false);
            },
          })
        }
      />
    </Screen>
  );
}

/** A sector always wears the same tone, picked from its id: the rule every screen follows. */
function sectorTone(sectorId: string): SectorTone {
  let hash = 0;
  for (const char of sectorId) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return SECTOR_TONES[hash % SECTOR_TONES.length] ?? "ink";
}

const waitsForPerson = (run: ProcessRun) => run.status === "waiting" && run.wait?.kind === "decision";

const stepName = (step: ProcessRunStep | undefined, stepOf: (id: string) => ProcessStep | undefined) =>
  step === undefined ? "" : (stepOf(step.stepId)?.title ?? step.stepId);

/** "today at 9:12", "yesterday at 9:12", "on Dec 2, 2026 at 9:12", from the app's clock. */
function useWhen() {
  const t = useMessages("processes");
  const { locale } = useLocale();
  const clock = useClock();
  return useMemo(() => {
    const time = new Intl.DateTimeFormat(locale, { timeStyle: "short" });
    const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium" });
    const day = (at: Date) => new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
    return (iso: string) => {
      const at = new Date(iso);
      const days = Math.round((day(new Date(clock.now())) - day(at)) / 86_400_000);
      if (days === 0) return t("run.when.today", { time: time.format(at) });
      if (days === 1) return t("run.when.yesterday", { time: time.format(at) });
      return t("run.when.on", { date: date.format(at), time: time.format(at) });
    };
  }, [locale, clock, t]);
}

/** One sentence: what started the run and when. A dry run says so first. */
function StartedSentence({ workspaceId, run }: { workspaceId: string; run: ProcessRun }) {
  const t = useMessages("processes");
  const when = useWhen();
  const actor = run.trigger === "routine" || run.trigger === "event" ? null : run.startedBy;
  const members = useApiQuery("listMembers", { workspaceId }, { enabled: actor?.type === "person" });
  const agents = useApiQuery("listAgents", { workspaceId }, { enabled: actor?.type === "agent" });
  const name =
    actor === null
      ? undefined
      : actor.type === "person"
        ? members.data?.find((member) => member.userId === actor.id)?.name
        : agents.data?.find((agent) => agent.id === actor.id)?.name;
  const sentence =
    run.startedAt === null
      ? t("run.queuedAt", { when: when(run.createdAt) })
      : name !== undefined
        ? t("run.by.person", { name, when: when(run.startedAt) })
        : t(`run.by.${run.trigger}`, { when: when(run.startedAt) });
  return <>{run.mode === "dry_run" ? t("run.dry", { sentence }) : sentence}</>;
}

/** Where the run stands, in quiet words: amber when it waits for a person, red when it failed. */
function RunState({ run }: { run: ProcessRun }) {
  const t = useMessages("processes");
  const duration = useDuration();
  switch (run.status) {
    case "succeeded":
      return run.startedAt !== null && run.finishedAt !== null
        ? t("run.state.doneIn", { took: duration(Date.parse(run.finishedAt) - Date.parse(run.startedAt)) })
        : t("run.state.done");
    case "failed":
      return <span className="process-run__failed">{t("run.state.failed")}</span>;
    case "waiting":
      return waitsForPerson(run) ? t("run.state.waitsForYou") : t("run.state.waiting");
    default:
      return t(`run.state.${run.status}`);
  }
}

/**
 * The steps in order, one row each. A step stopped on a person's answer becomes a group of its own where it
 * stands, answered here; the steps after it follow in another group.
 */
function Steps({
  workspaceId,
  run,
  steps,
  stepOf,
  manage,
  onOpen,
}: {
  workspaceId: string;
  run: ProcessRun;
  steps: ReturnType<typeof useApiQuery<"listProcessRunSteps">>;
  stepOf: (id: string) => ProcessStep | undefined;
  manage: boolean;
  onOpen: (id: string) => void;
}) {
  const t = useMessages("processes");
  const outcome = useOutcome(workspaceId, run.processId);
  if (steps.data === undefined)
    return (
      <Group label={t("run.steps")} list={false}>
        <Row
          kind="property"
          title={steps.isError ? outcome.describe(steps.error) : t("run.loading")}
          className="process-run__note-row"
        />
      </Group>
    );
  if (steps.data.length === 0)
    return (
      <Group label={t("run.steps")} list={false}>
        <Row kind="property" title={t("run.steps.none")} className="process-run__note-row" />
      </Group>
    );

  const list = steps.data;
  const asking = list.findIndex(
    (step) => step.status === "waiting" && step.decisionItemId !== null && waitsForPerson(run),
  );
  const row = (step: ProcessRunStep) => (
    <StepRow key={step.id} run={run} step={step} stepOf={stepOf} onOpen={() => onOpen(step.id)} />
  );
  if (asking === -1)
    return (
      <Group label={t("run.steps")} list>
        {list.map(row)}
      </Group>
    );

  const before = list.slice(0, asking);
  const after = list.slice(asking + 1);
  const waiting = list[asking];
  return (
    <>
      {before.length > 0 && (
        <Group label={t("run.steps")} list>
          {before.map(row)}
        </Group>
      )}
      {waiting?.decisionItemId != null && (
        <AskGroup
          workspaceId={workspaceId}
          run={run}
          decisionId={waiting.decisionItemId}
          stepName={stepName(waiting, stepOf)}
          label={before.length === 0 ? t("run.steps") : undefined}
          manage={manage}
        />
      )}
      {after.length > 0 && (
        <Group aria-label={t("run.steps")} list>
          {after.map(row)}
        </Group>
      )}
    </>
  );
}

function StepRow({
  run,
  step,
  stepOf,
  onOpen,
}: {
  run: ProcessRun;
  step: ProcessRunStep;
  stepOf: (id: string) => ProcessStep | undefined;
  onOpen: () => void;
}) {
  const t = useMessages("processes");
  const duration = useDuration();
  const when = useWhen();
  const answerLabel = useAnswerLabel();
  const took =
    step.startedAt !== null && step.finishedAt !== null
      ? Date.parse(step.finishedAt) - Date.parse(step.startedAt)
      : null;
  const said = ((): string => {
    switch (step.status) {
      case "running":
        return t("run.step.running");
      case "pending":
        return t("run.step.pending");
      case "skipped":
        return t("run.step.skipped");
      case "canceled":
        return t("run.step.canceled");
      case "failed":
        return step.error ?? t("run.step.failed");
      case "waiting": {
        const wait = run.wait?.stepId === step.stepId ? run.wait : null;
        if (wait?.kind === "event") return t("run.step.waitEvent", { event: wait.eventType });
        if (wait?.kind === "duration") return t("run.step.waitUntil", { when: when(wait.until) });
        if (wait?.kind === "decision") return t("run.step.waitDecision");
        return t("run.step.waiting");
      }
      case "succeeded": {
        const answer = step.output?.outcome;
        if (step.kind === "wait_decision" && typeof answer === "string" && answer !== "")
          return t("run.step.answered", { answer: answerLabel(answer) });
        if (step.kind === "fan_out") {
          const fanOut = parseFanOutOutput(step.output);
          if (fanOut !== null)
            return fanOut.failed > 0
              ? t("run.fanOut.countsFailed", {
                  succeeded: fanOut.succeeded,
                  failed: fanOut.failed,
                  total: fanOut.total,
                })
              : t("run.fanOut.counts", { succeeded: fanOut.succeeded, total: fanOut.total });
        }
        const kind = STEP_KINDS.find((each) => each === step.kind);
        return kind === undefined ? t("step.status.succeeded") : t(`run.step.did.${kind}`);
      }
    }
  })();
  const detail = step.attempt > 1 ? t("run.step.attempt", { sentence: said, n: step.attempt }) : said;
  const opens = step.output !== null || step.error !== null || step.decisionItemId !== null;
  return (
    <Row
      title={stepName(step, stepOf)}
      detail={detail}
      value={step.status === "running" ? <Ticker /> : took === null ? undefined : duration(took)}
      className={
        step.status === "failed" ? "process-run__line process-run__line--failed" : "process-run__line"
      }
      onClick={opens ? onOpen : undefined}
      trailing={opens ? "chevron" : undefined}
    />
  );
}

const INTERNAL_KEYS = new Set(["_risk", "_progress"]);

/** Strips server-internal provenance and checkpoint fields so the UI never displays them. */
function stripInternal(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripInternal);
  if (typeof value !== "object" || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (INTERNAL_KEYS.has(key)) continue;
    out[key] = stripInternal(entry);
  }
  return out;
}

type ParsedFanOutItem = {
  id: string;
  role?: string;
  status: "succeeded" | "failed";
  output?: string;
  error?: string;
};

type ParsedFanOut = {
  mode: "map" | "orchestrate";
  total: number;
  succeeded: number;
  failed: number;
  items: ParsedFanOutItem[];
  summary?: string;
};

/** Reads the public fields of a `fan_out` step output (`worker-loop.ts`), ignoring `_risk` and `_progress`. */
function parseFanOutOutput(output: Record<string, unknown> | null): ParsedFanOut | null {
  if (output === null || !Array.isArray(output.items)) return null;
  if (
    typeof output.total !== "number" ||
    typeof output.succeeded !== "number" ||
    typeof output.failed !== "number"
  )
    return null;
  const items: ParsedFanOutItem[] = [];
  for (const entry of output.items) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.id !== "string" || (record.status !== "succeeded" && record.status !== "failed"))
      continue;
    items.push({
      id: record.id,
      ...(typeof record.role === "string" && record.role !== "" ? { role: record.role } : {}),
      status: record.status,
      ...(typeof record.output === "string" ? { output: record.output } : {}),
      ...(typeof record.error === "string" ? { error: record.error } : {}),
    });
  }
  return {
    mode: output.mode === "orchestrate" ? "orchestrate" : "map",
    total: output.total,
    succeeded: output.succeeded,
    failed: output.failed,
    items,
    ...(typeof output.summary === "string" && output.summary.trim() !== ""
      ? { summary: output.summary }
      : {}),
  };
}

/** Parallel subagent counts, optional summary, and per-item results for a `fan_out` step. */
function FanOutDetails({ fanOut }: { fanOut: ParsedFanOut }) {
  const t = useMessages("processes");
  return (
    <>
      <Row
        kind="property"
        title={t(`run.fanOut.mode.${fanOut.mode}`)}
        value={t("run.fanOut.summaryCounts", {
          succeeded: fanOut.succeeded,
          failed: fanOut.failed,
          total: fanOut.total,
        })}
      />
      {fanOut.summary !== undefined && (
        <div className="processes__field-row">
          <p className="processes__timeline-name">{t("run.fanOut.summary")}</p>
          <p className="processes__meta">{fanOut.summary}</p>
        </div>
      )}
      <ul className="processes__step-rows" aria-label={t("run.fanOut.items")}>
        {fanOut.items.map((item) => (
          <li key={item.id} className="processes__field-row">
            <div className="processes__timeline-item" data-status={item.status}>
              <p>
                <span className="processes__timeline-name">
                  {item.role ? `${item.id} · ${item.role}` : item.id}
                </span>{" "}
                <span className="processes__timeline-status">{t(`run.fanOut.item.${item.status}`)}</span>
              </p>
              {item.status === "succeeded" && item.output !== undefined && item.output !== "" && (
                <p className="processes__meta">{item.output}</p>
              )}
              {item.status === "failed" && item.error !== undefined && item.error !== "" && (
                <p className="processes__error">{item.error}</p>
              )}
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}

/** One breakdown group per completed `fan_out` step on the run page. */
function FanOutBreakdowns({
  steps,
  stepOf,
}: {
  steps: readonly ProcessRunStep[];
  stepOf: (id: string) => ProcessStep | undefined;
}) {
  const t = useMessages("processes");
  const groups = steps.flatMap((step) => {
    if (step.kind !== "fan_out") return [];
    const fanOut = parseFanOutOutput(step.output);
    return fanOut === null ? [] : [{ step, fanOut }];
  });
  if (groups.length === 0) return null;
  return (
    <>
      {groups.map(({ step, fanOut }) => (
        <Group key={step.id} label={t("run.fanOut.title", { step: stepName(step, stepOf) })} list={false}>
          <FanOutDetails fanOut={fanOut} />
        </Group>
      ))}
    </>
  );
}

/** A step's full record in the drawer: its error, its decision and everything it gave back. */
function StepRecord({
  workspaceId,
  step,
  name,
}: {
  workspaceId: string;
  step: ProcessRunStep;
  name: string;
}) {
  const t = useMessages("processes");
  const fanOut = step.kind === "fan_out" ? parseFanOutOutput(step.output) : null;
  return (
    <>
      {step.error !== null && <p className="process-run__drawer-error">{step.error}</p>}
      {step.decisionItemId !== null && (
        <AppLink
          className="process-run__drawer-link"
          route="decision"
          params={{ workspaceId, decisionId: step.decisionItemId }}
        >
          {t("run.decision.open")}
        </AppLink>
      )}
      {fanOut !== null && <FanOutDetails fanOut={fanOut} />}
      {step.output !== null && (
        <JsonView value={stripInternal(step.output)} label={t("run.step.drawer", { step: name })} />
      )}
    </>
  );
}

/** The question a waiting step asks, like any decision: why it stopped and the two answers, decided here. */
function AskGroup({
  workspaceId,
  run,
  decisionId,
  stepName,
  label,
  manage,
}: {
  workspaceId: string;
  run: ProcessRun;
  decisionId: string;
  stepName: string;
  label: string | undefined;
  manage: boolean;
}) {
  const t = useMessages("processes");
  const when = useWhen();
  const decision = useApiQuery("getDecision", { workspaceId, decisionId });
  const item = decision.data;
  const open = item?.status === "pending";
  // The run's own row already says it waits for the person: this one says by when, or that it was answered.
  const due = !open || item?.dueAt == null ? undefined : t("run.decision.due", { when: when(item.dueAt) });
  return (
    <Group label={label} list={false} className="process-run__ask">
      <IdentityRow
        tile={<Tile tone={sectorTone(run.sectorId)} icon={Scale} />}
        name={item?.title ?? stepName}
        nameAs="h3"
        description={t("run.decision.asked", { step: stepName })}
        value={item !== undefined && !open ? t("run.decision.answered") : due}
        valueTone={open ? "decision" : "muted"}
      />
      <Row
        kind="property"
        title={item === undefined ? t("run.decision.answer") : t("run.decision.why")}
        value={item?.summary === "" ? undefined : item?.summary}
        link={<AppLink route="decision" params={{ workspaceId, decisionId }} />}
      />
      {item !== undefined && open && (
        <Answers workspaceId={workspaceId} run={run} item={item} manage={manage} />
      )}
    </Group>
  );
}

/** The two answers a question takes, or nothing when it takes another kind of answer (the row links to it). */
function Answers({
  workspaceId,
  run,
  item,
  manage,
}: {
  workspaceId: string;
  run: ProcessRun;
  item: DecisionItem;
  manage: boolean;
}) {
  const t = useMessages("processes");
  const outcome = useOutcome(workspaceId, run.processId);
  const answerLabel = useAnswerLabel();
  const approval = useApiQuery(
    "getApproval",
    { workspaceId, approvalId: item.approvalId ?? "" },
    { enabled: item.approvalId !== null },
  );
  const runArgs = { workspaceId, processId: run.processId, runId: run.id };
  const resolve = useApiMutation("resolveDecision", {
    invalidates: () => [
      { method: "getDecision", args: { workspaceId, decisionId: item.id } },
      { method: "listDecisions", args: { workspaceId } },
      { method: "getProcessRun", args: runArgs },
      { method: "listProcessRunSteps", args: runArgs },
    ],
  });

  const options = ((): { choice: string; label: string }[] | null => {
    if (item.approvalId !== null) {
      if (approval.data?.decidable !== true) return null;
      return [
        { choice: "reject", label: t("run.decision.reject") },
        { choice: "approve", label: t("run.decision.approve") },
      ];
    }
    if (!manage) return null;
    const offered = Array.isArray(item.payload.options) ? item.payload.options : [];
    const texts = offered.filter((each): each is string => typeof each === "string" && each !== "");
    if (texts.length !== 2 || item.payload.allowFreeText === true) return null;
    // The first option is the one the process expects: it takes the dark button, on the right.
    return [texts[1], texts[0]].map((choice) => ({ choice: choice ?? "", label: answerLabel(choice ?? "") }));
  })();
  if (options === null) return null;

  const send = (choice: string) =>
    resolve.mutate(
      {
        workspaceId,
        decisionId: item.id,
        body: {
          choice,
          ...(choice === "approve" && approval.data?.payloadHash != null
            ? { payloadHash: approval.data.payloadHash }
            : {}),
        },
      },
      { onSuccess: () => outcome.done(t("run.decision.done")), onError: outcome.failed },
    );
  return (
    <GroupActions>
      {options.map((option, index) => (
        <Button
          key={option.choice}
          variant={index === options.length - 1 ? "primary" : "quiet"}
          disabled={resolve.isPending}
          loading={resolve.isPending && resolve.variables?.body.choice === option.choice}
          onClick={() => send(option.choice)}
        >
          {option.label}
        </Button>
      ))}
    </GroupActions>
  );
}

/** An answer as the person reads it: the server's own approve and reject in their language, others as written. */
function useAnswerLabel() {
  const t = useMessages("processes");
  return (choice: string): string =>
    choice === "approve"
      ? t("run.decision.approve")
      : choice === "reject"
        ? t("run.decision.reject")
        : choice;
}

type Made = { key: string; title: string; detail: string; value: string; link?: ReactElement };

const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

/** What the run's finished writes created or changed in the workspace, each linked to where it lives. */
function Produced({
  workspaceId,
  steps,
  stepOf,
}: {
  workspaceId: string;
  steps: readonly ProcessRunStep[];
  stepOf: (id: string) => ProcessStep | undefined;
}) {
  const t = useMessages("processes");
  // A step records the page it wrote by id; the wiki opens a page by its slug.
  const wrotePage = steps.some((step) => step.status === "succeeded" && text(step.output?.pageId) !== null);
  const pages = useApiQuery("listWikiPages", { workspaceId }, { enabled: wrotePage });
  const made = steps.flatMap((step): Made[] => {
    if (step.status !== "succeeded" || step.output === null) return [];
    const spec = stepOf(step.stepId);
    const name = spec?.title ?? step.stepId;
    const out = step.output;
    if (step.kind === "connector_action") {
      const service = spec?.kind === "connector_action" ? spec.config.service : "";
      return [
        {
          key: step.id,
          title: name,
          detail: service === "" ? t("run.step.did.connector_action") : t("run.made.connector", { service }),
          value: t("run.made.done"),
        },
      ];
    }
    if (step.kind !== "mutate_workspace") return [];
    const config = spec?.kind === "mutate_workspace" ? spec.config : null;
    const value = config === null ? t("run.made.done") : t(`run.made.${config.operation}`);
    const id = text(out.id);
    const baseId = text(out.baseId);
    if (id !== null && baseId !== null)
      return [
        {
          key: step.id,
          title: name,
          detail: t("run.made.base_row"),
          value,
          link: <AppLink route="baseRow" params={{ workspaceId, baseId, rowId: id }} />,
        },
      ];
    if (typeof out.number === "number")
      return [
        {
          key: step.id,
          title: text(out.title) ?? name,
          detail: t("run.made.issue"),
          value,
          link: <AppLink route="issue" params={{ workspaceId, issueSeq: String(out.number) }} />,
        },
      ];
    const pageId = text(out.pageId);
    if (config?.target === "wiki_page" && pageId !== null) {
      // No link while the list loads, or for a page this person can't read or that is gone.
      const slug = pages.data?.find((page) => page.id === pageId)?.slug;
      return [
        {
          key: step.id,
          title: text(out.title) ?? name,
          detail: t("run.made.wiki_page"),
          value,
          ...(slug !== undefined && {
            link: <AppLink route="wikiPage" params={{ workspaceId, pageId: slug }} />,
          }),
        },
      ];
    }
    return [
      {
        key: step.id,
        title: name,
        detail: config === null ? t("run.step.did.mutate_workspace") : t(`run.made.${config.target}`),
        value,
      },
    ];
  });
  if (made.length === 0) return null;
  return (
    <Group label={t("run.produced")}>
      {made.map((each) => (
        <Row
          key={each.key}
          title={each.title}
          detail={each.detail}
          value={each.value}
          link={each.link}
          className="process-run__line"
        />
      ))}
    </Group>
  );
}

/** A dry run's writes, each with what the gate would have said. */
function WouldWrite({ writes }: { writes: NonNullable<ProcessRun["wouldDo"]> }) {
  const t = useMessages("processes");
  const said = (decision: string) =>
    decision === "allow" || decision === "ask" || decision === "deny" ? t(`run.would.${decision}`) : decision;
  if (writes.length === 0)
    return (
      <Group label={t("run.would")} list={false}>
        <Row kind="property" title={t("run.would.none")} className="process-run__note-row" />
      </Group>
    );
  return (
    <Group label={t("run.would")}>
      {writes.map((write, index) => (
        <Row
          // biome-ignore lint/suspicious/noArrayIndexKey: the writes have no id and keep their order.
          key={index}
          title={write.title}
          detail={`${write.tool} · ${write.effect}`}
          className="process-run__line"
          value={said(write.decision)}
        />
      ))}
    </Group>
  );
}
