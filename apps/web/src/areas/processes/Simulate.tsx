// The dry run, a sub-view of the process: the server walks the saved draft or a published version with an input
// and, for each decision it meets, the answer the person picks. The decisions offered are the walked spec's own,
// the saved draft's and not the working copy's, so an answer always reaches the step it was typed for. Nothing is
// written, called or sent; the result shows each step as it would go, the gates' decisions and every write the
// run would make.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Process, ProcessVersion } from "@vanr/contract";
import { Button, Callout, Field, Group, GroupActions, GroupLabel, Input, Row, Textarea } from "@vanr/ui";
import { useId, useState } from "react";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { JsonView, readJsonObject } from "./shared.tsx";
import { decisionSteps, type ProcessSpec, readSpec, STEP_KINDS } from "./spec.ts";

type SimStep = { stepId: string; kind: string; status: string; outcome: string | null; error: string | null };
type WouldDo = { tool: string; title: string; effect: string; decision: string };

const text = (value: unknown) => (typeof value === "string" ? value : value == null ? null : String(value));

/** The server's walk, read field by field: it sends plain records. */
export function readSimulation(simulation: {
  status: string;
  steps: Record<string, unknown>[];
  wouldDo: Record<string, unknown>[];
  output: Record<string, unknown>;
}) {
  return {
    status: simulation.status,
    steps: simulation.steps.map(
      (step): SimStep => ({
        stepId: text(step.stepId) ?? "",
        kind: text(step.kind) ?? "",
        status: text(step.status) ?? "",
        outcome: text(step.outcome),
        error: text(step.error),
      }),
    ),
    wouldDo: simulation.wouldDo.map(
      (write): WouldDo => ({
        tool: text(write.tool) ?? "",
        title: text(write.title) ?? "",
        effect: text(write.effect) ?? "",
        decision: text(write.decision) ?? "",
      }),
    ),
    output: simulation.output,
  };
}

/** The answers typed so far, by step id; a step id is never read off the object's prototype. */
export type Answers = ReadonlyMap<string, string>;

/** The answers to send: the ones typed for the spec's decisions, trimmed, none left empty. */
export function givenAnswers(spec: ProcessSpec | null, answers: Answers): Record<string, string> {
  const given: Record<string, string> = Object.create(null);
  for (const step of spec === null ? [] : decisionSteps(spec)) {
    const answer = answers.get(step.id)?.trim() ?? "";
    if (answer !== "") given[step.id] = answer;
  }
  return { ...given };
}

export function SimulatePanel({
  workspaceId,
  process,
  versions,
  dirty,
}: {
  workspaceId: string;
  process: Process;
  versions: readonly ProcessVersion[];
  dirty: boolean;
}) {
  const t = useMessages("processes");
  const describe = useErrorMessage("processes");
  const id = useId();
  const hasDraft = process.draftSpec !== null;
  const [source, setSource] = useState<string>(
    hasDraft || process.version === null ? "draft" : String(process.version),
  );
  const [input, setInput] = useState("{}");
  const [answers, setAnswers] = useState<Answers>(() => new Map());
  const run = useApiMutation("simulateProcess");
  const version = source === "draft" ? null : source;
  const pinned = useApiQuery(
    "getProcessVersion",
    version === null ? undefined : { workspaceId, processId: process.id, n: version },
    { enabled: version !== null },
  );
  // The saved draft is what the server walks; the working copy may have renamed or added decisions since.
  const spec = readSpec(version === null ? process.draftSpec : pinned.data?.spec);
  const decisions = spec === null ? [] : decisionSteps(spec);
  const parsed = readJsonObject(input);
  const result = run.data === undefined ? null : readSimulation(run.data);

  const simulate = () => {
    if (!parsed.ok) return;
    const given = givenAnswers(spec, answers);
    run.mutate({
      workspaceId,
      processId: process.id,
      body: {
        input: parsed.value,
        ...(version === null ? { draft: true } : { version: Number(version) }),
        ...(Object.keys(given).length > 0 ? { answers: given } : {}),
      },
    });
  };

  return (
    <section className="processes__sim-panel" aria-label={t("sim.title")}>
      <Group label={t("sim.title")} className="processes__fields">
        <p className="processes__field-row processes__hint">{t("sim.intro")}</p>
        <Field label={t("sim.source")} controlId={`${id}-source`}>
          <select
            id={`${id}-source`}
            className="processes__select"
            value={source}
            onChange={(event) => {
              setSource(event.target.value);
              run.reset();
            }}
          >
            {hasDraft && <option value="draft">{t("sim.source.draft")}</option>}
            {versions.map((each) => (
              <option key={each.n} value={String(each.n)}>
                {t("sim.source.version", { n: each.n })}
              </option>
            ))}
          </select>
        </Field>
        {source === "draft" && dirty && (
          <p className="processes__field-row processes__hint" data-tone="warning">
            {t("sim.unsaved")}
          </p>
        )}
        <Field
          label={t("sim.input")}
          hint={t("json.hint")}
          error={parsed.ok ? undefined : t("field.json.invalid")}
        >
          <Textarea
            mono
            rows={4}
            spellCheck={false}
            value={input}
            onChange={(event) => setInput(event.target.value)}
          />
        </Field>
        {decisions.length === 0 && (
          <GroupActions>
            <Button variant="primary" loading={run.isPending} disabled={!parsed.ok} onClick={simulate}>
              {t("sim.run")}
            </Button>
          </GroupActions>
        )}
      </Group>
      {decisions.length > 0 && (
        <Group label={t("sim.answers")} className="processes__fields">
          <p className="processes__field-row processes__hint">{t("sim.answers.hint")}</p>
          {decisions.map((step) => (
            <Field key={step.id} label={step.title || step.id}>
              <Input
                value={answers.get(step.id) ?? ""}
                placeholder={t("sim.answers.default")}
                onChange={(event) => {
                  const value = event.target.value;
                  setAnswers((all) => new Map(all).set(step.id, value));
                }}
              />
            </Field>
          ))}
          <GroupActions>
            <Button variant="primary" loading={run.isPending} disabled={!parsed.ok} onClick={simulate}>
              {t("sim.run")}
            </Button>
          </GroupActions>
        </Group>
      )}
      {run.isError && (
        <Callout tone="danger" role="alert" className="processes__alert">
          {describe(run.error)}
        </Callout>
      )}
      {result !== null && <SimulationResult result={result} />}
    </section>
  );
}

function SimulationResult({ result }: { result: ReturnType<typeof readSimulation> }) {
  const t = useMessages("processes");
  const kindName = (kind: string) => {
    const known = STEP_KINDS.find((each) => each === kind);
    return known === undefined ? kind : t(`kind.${known}`);
  };
  const succeeded = result.status === "succeeded";
  return (
    <section className="processes__sim" aria-label={t("sim.result")}>
      <Group label={t("sim.result")}>
        <Row
          kind="property"
          title={t(`sim.status.${succeeded ? "succeeded" : "failed"}`)}
          value={t("sim.nothingWritten")}
          valueTone={succeeded ? "muted" : "strong"}
        />
      </Group>
      <Group label={t("sim.trace")}>
        {result.steps.map((step) => (
          <Row
            key={step.stepId}
            title={step.stepId}
            detail={
              step.error ??
              (step.outcome !== null
                ? `${kindName(step.kind)} · ${t("sim.outcome", { outcome: step.outcome })}`
                : kindName(step.kind))
            }
            value={t(`step.status.${stepStatus(step.status)}`)}
            valueTone={step.status === "failed" ? "strong" : step.status === "waiting" ? "decision" : "muted"}
          />
        ))}
      </Group>
      <GroupLabel>{t("sim.wouldDo")}</GroupLabel>
      {result.wouldDo.length === 0 ? (
        <p className="processes__empty">{t("sim.wouldDo.none")}</p>
      ) : (
        <Group className="processes__table-group">
          <WouldDoTable writes={result.wouldDo} />
        </Group>
      )}
      <details className="processes__output">
        <summary>{t("sim.output")}</summary>
        <JsonView value={result.output} label={t("sim.output")} />
      </details>
    </section>
  );
}

/** The writes a dry run would make, with the effect gate's decision on each. */
export function WouldDoTable({ writes }: { writes: readonly WouldDo[] }) {
  const t = useMessages("processes");
  return (
    <table className="processes__table" aria-label={t("sim.wouldDo")}>
      <thead>
        <tr>
          <th scope="col">{t("sim.col.step")}</th>
          <th scope="col">{t("sim.col.tool")}</th>
          <th scope="col">{t("sim.col.effect")}</th>
          <th scope="col">{t("sim.col.decision")}</th>
        </tr>
      </thead>
      <tbody>
        {writes.map((write, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: writes have no id and keep their order.
          <tr key={index}>
            <td>{write.title}</td>
            <td>
              <code>{write.tool}</code>
            </td>
            <td>{write.effect}</td>
            <td data-decision={write.decision}>{gateText(t, write.decision)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const GATE_DECISIONS = ["allow", "ask", "deny"] as const;
type GateDecision = (typeof GATE_DECISIONS)[number];
const gateText = (t: ReturnType<typeof useMessages<"processes">>, decision: string) => {
  const known = GATE_DECISIONS.find((each) => each === decision);
  return known === undefined ? decision : t(`gate.${known satisfies GateDecision}`);
};

const STEP_STATUSES = [
  "succeeded",
  "failed",
  "skipped",
  "pending",
  "running",
  "waiting",
  "canceled",
] as const;
const stepStatus = (status: string) => STEP_STATUSES.find((each) => each === status) ?? "pending";
