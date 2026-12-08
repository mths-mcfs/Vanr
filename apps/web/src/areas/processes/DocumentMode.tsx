// The document view of a spec: what starts the process, which step comes first, then one card per step in the
// spec's order with what it does and where it goes next. Every change goes straight to the working copy, and
// what keeps the process from being published shows next to the step it is about. For a person who may not
// change the process every control is disabled and nothing offers to add.
import { Button, Callout, Checkbox, Input } from "@vanr/ui";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { useMessages } from "../../i18n/react.tsx";
import { type Draft, Drafter } from "./Drafter.tsx";
import { ChoiceField, TextField } from "./fields.tsx";
import { StepConfig } from "./StepConfig.tsx";
import { IssueList } from "./shared.tsx";
import {
  addEdge,
  addStep,
  freshStepId,
  issuesByStep,
  labelEdge,
  moveStep,
  newStep,
  newTrigger,
  type ProcessSpec,
  type ProcessSpecIssue,
  type ProcessStep,
  removeEdge,
  removeStep,
  replaceStep,
  STEP_KINDS,
  type StepKind,
  setEntry,
  setTriggers,
  TRIGGER_KINDS,
  withReads,
} from "./spec.ts";

export const stepAnchor = (id: string) => `process-step-${id}`;

/** Makes new steps with the interface's words for their title and first text. */
export function useStepMaker() {
  const t = useMessages("processes");
  return (kind: StepKind, id: string, keep?: Parameters<typeof newStep>[4]) =>
    newStep(kind, id, t(`kind.${kind}`), t("step.prompt"), keep);
}

export function DocumentMode({
  workspaceId,
  sectorId,
  spec,
  issues,
  focus,
  readOnly,
  onChange,
}: {
  workspaceId: string;
  sectorId: string;
  spec: ProcessSpec;
  issues: readonly ProcessSpecIssue[];
  /** A step to bring into view, e.g. picked on the canvas. */
  focus: string | null;
  /** For a person who may not change the process: shown, not edited, and no drafter. */
  readOnly: boolean;
  onChange: (spec: ProcessSpec) => void;
}) {
  const t = useMessages("processes");
  const make = useStepMaker();
  const id = useId();
  const [kind, setKind] = useState<StepKind>("agent_task");
  const byStep = issuesByStep(issues, spec);
  const general = issues.filter((issue) => issue.stepIds.length === 0 && issue.path?.[0] !== "steps");
  const kindOptions = STEP_KINDS.map((value) => ({ value, label: t(`kind.${value}`) }));

  useEffect(() => {
    if (focus === null) return;
    const card = document.getElementById(stepAnchor(focus));
    card?.scrollIntoView?.({ block: "start" });
    card?.focus({ preventScroll: true });
  }, [focus]);

  const replaceWithDraft = (draft: Draft) => onChange({ ...draft.spec, name: spec.name });

  return (
    <fieldset className="processes__document" disabled={readOnly}>
      <section className="processes__card" aria-label={t("doc.about")}>
        <h2 className="processes__card-title">{t("doc.about")}</h2>
        <TextField
          label={t("doc.name")}
          value={spec.name}
          maxLength={200}
          onChange={(name) => onChange({ ...spec, name })}
        />
        <TextField
          label={t("doc.description")}
          multiline
          maxLength={4000}
          value={spec.description ?? ""}
          onChange={(description) => {
            const { description: _old, ...rest } = spec;
            onChange(description === "" ? rest : { ...spec, description });
          }}
        />
        {!readOnly && (
          <details className="processes__inline-drafter">
            <summary>{t("doc.drafter")}</summary>
            <p className="page__muted">{t("doc.drafter.hint")}</p>
            <Drafter
              workspaceId={workspaceId}
              sectorId={sectorId}
              keepLabel={t("doc.drafter.replace")}
              onKeep={replaceWithDraft}
            />
          </details>
        )}
      </section>

      <section className="processes__card" aria-label={t("doc.triggers")}>
        <h2 className="processes__card-title">{t("doc.triggers")}</h2>
        <p className="page__muted">{t("doc.triggers.hint")}</p>
        <ul className="processes__plain">
          {spec.triggers.map((trigger, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: triggers have no id; their place is who they are.
            <li key={index} className="processes__row">
              <ChoiceField
                label={t("doc.trigger.kind", { n: index + 1 })}
                value={trigger.kind}
                options={TRIGGER_KINDS.map((value) => ({ value, label: t(`trigger.${value}`) }))}
                onChange={(next) =>
                  onChange(
                    setTriggers(
                      spec,
                      spec.triggers.map((each, at) => (at === index ? newTrigger(next) : each)),
                    ),
                  )
                }
              />
              {trigger.kind === "event" && (
                <TextField
                  label={t("field.event")}
                  hint={t("field.event.hint")}
                  mono
                  value={trigger.event}
                  onChange={(event) =>
                    onChange(
                      setTriggers(
                        spec,
                        spec.triggers.map((each, at) => (at === index ? { ...trigger, event } : each)),
                      ),
                    )
                  }
                />
              )}
              <Button
                variant="ghost"
                size="sm"
                icon={<Trash2 size={14} aria-hidden="true" />}
                aria-label={t("doc.trigger.remove", { n: index + 1 })}
                disabled={spec.triggers.length <= 1}
                onClick={() =>
                  onChange(
                    setTriggers(
                      spec,
                      spec.triggers.filter((_, at) => at !== index),
                    ),
                  )
                }
              />
            </li>
          ))}
        </ul>
        {!readOnly && (
          <Button
            size="sm"
            icon={<Plus size={14} aria-hidden="true" />}
            onClick={() => onChange(setTriggers(spec, [...spec.triggers, newTrigger("manual")]))}
          >
            {t("doc.trigger.add")}
          </Button>
        )}
      </section>

      <section className="processes__card" aria-label={t("doc.steps")}>
        <h2 className="processes__card-title">{t("doc.steps")}</h2>
        {spec.steps.length === 0 ? (
          <p className="page__muted">{readOnly ? t("doc.steps.none") : t("doc.steps.empty")}</p>
        ) : (
          <ChoiceField
            label={t("doc.entry")}
            value={spec.entry ?? ""}
            options={[
              ...(spec.entry === undefined ? [{ value: "", label: t("doc.entry.none") }] : []),
              ...spec.steps.map((step) => ({ value: step.id, label: step.title || step.id })),
            ]}
            onChange={(entry) => entry !== "" && onChange(setEntry(spec, entry))}
          />
        )}
        {!readOnly && (
          <div className="processes__row">
            <ChoiceField label={t("doc.addKind")} value={kind} options={kindOptions} onChange={setKind} />
            <Button
              icon={<Plus size={16} aria-hidden="true" />}
              onClick={() =>
                onChange(
                  addStep(
                    spec,
                    make(
                      kind,
                      freshStepId(
                        kind,
                        spec.steps.map((s) => s.id),
                      ),
                    ),
                  ),
                )
              }
            >
              {t("doc.addStep")}
            </Button>
          </div>
        )}
        {general.length > 0 && (
          <Callout tone="warning">
            <IssueList issues={general} label={t("doc.issues")} />
          </Callout>
        )}
      </section>

      <ol className="processes__steps" aria-labelledby={`${id}-steps`}>
        <span id={`${id}-steps`} className="vr-visually-hidden">
          {t("doc.steps")}
        </span>
        {spec.steps.map((step, index) => (
          <li key={step.id}>
            <StepCard
              spec={spec}
              step={step}
              index={index}
              issues={byStep.get(step.id) ?? []}
              kindOptions={kindOptions}
              onChange={onChange}
            />
          </li>
        ))}
      </ol>
    </fieldset>
  );
}

function StepCard({
  spec,
  step,
  index,
  issues,
  kindOptions,
  onChange,
}: {
  spec: ProcessSpec;
  step: ProcessStep;
  index: number;
  issues: readonly ProcessSpecIssue[];
  kindOptions: { value: StepKind; label: string }[];
  onChange: (spec: ProcessSpec) => void;
}) {
  const t = useMessages("processes");
  const make = useStepMaker();
  const name = step.title || step.id;
  const update = (next: ProcessStep) => onChange(replaceStep(spec, step.id, next));
  const others = spec.steps.filter((each) => each.id !== step.id);
  const reads = step.context?.steps ?? [];
  const toggleRead = (id: string, on: boolean) =>
    update(withReads(step, on ? [...reads, id] : reads.filter((read) => read !== id)));

  return (
    <section
      id={stepAnchor(step.id)}
      tabIndex={-1}
      className="processes__card processes__step"
      aria-label={name}
      data-invalid={issues.length > 0 || undefined}
    >
      <header className="processes__step-head">
        <h3 className="processes__card-title">
          <span className="processes__step-n">{index + 1}</span> {name}
        </h3>
        {step.id === spec.entry && <span className="processes__entry">{t("doc.entryMark")}</span>}
        <code className="processes__id">{step.id}</code>
        <div className="processes__step-tools">
          <Button
            variant="ghost"
            size="sm"
            icon={<ArrowUp size={14} aria-hidden="true" />}
            aria-label={t("doc.step.up", { step: name })}
            disabled={index === 0}
            onClick={() => onChange(moveStep(spec, step.id, -1))}
          />
          <Button
            variant="ghost"
            size="sm"
            icon={<ArrowDown size={14} aria-hidden="true" />}
            aria-label={t("doc.step.down", { step: name })}
            disabled={index === spec.steps.length - 1}
            onClick={() => onChange(moveStep(spec, step.id, 1))}
          />
          <Button
            variant="ghost"
            size="sm"
            icon={<Trash2 size={14} aria-hidden="true" />}
            aria-label={t("doc.step.remove", { step: name })}
            onClick={() => onChange(removeStep(spec, step.id))}
          />
        </div>
      </header>
      <TextField
        label={t("doc.step.title")}
        value={step.title}
        maxLength={200}
        onChange={(title) => update({ ...step, title })}
      />
      <ChoiceField
        label={t("doc.step.kind")}
        value={step.kind}
        options={kindOptions}
        onChange={(kind) => {
          if (kind === step.kind) return;
          const { context, model, caps, ui } = step;
          update({
            ...make(kind, step.id, {
              ...(context === undefined ? {} : { context }),
              ...(model === undefined ? {} : { model }),
              ...(caps === undefined ? {} : { caps }),
              ...(ui === undefined ? {} : { ui }),
            }),
            title: step.title,
          });
        }}
      />
      <div className="processes__config">
        <StepConfig step={step} onChange={update} />
      </div>
      {others.length > 0 && (
        <fieldset className="processes__reads">
          <legend>{t("doc.step.reads")}</legend>
          {others.map((other) => (
            <Checkbox
              key={other.id}
              label={other.title || other.id}
              checked={reads.includes(other.id)}
              onCheckedChange={(checked) => toggleRead(other.id, checked === true)}
            />
          ))}
        </fieldset>
      )}
      <Transitions spec={spec} step={step} onChange={onChange} />
      {issues.length > 0 && <IssueList issues={issues} label={t("doc.step.issues", { step: name })} />}
    </section>
  );
}

/** Where a step goes next: its outgoing edges, each with the outcome that takes it. */
function Transitions({
  spec,
  step,
  onChange,
}: {
  spec: ProcessSpec;
  step: ProcessStep;
  onChange: (spec: ProcessSpec) => void;
}) {
  const t = useMessages("processes");
  const id = useId();
  const targets = spec.steps.filter((each) => each.id !== step.id);
  const [to, setTo] = useState("");
  const [when, setWhen] = useState("");
  const name = (stepId: string) => spec.steps.find((each) => each.id === stepId)?.title || stepId;
  const outgoing = spec.edges
    .map((edge, index) => ({ edge, index }))
    .filter(({ edge }) => edge.from === step.id);
  const target = targets.some((each) => each.id === to) ? to : (targets[0]?.id ?? "");
  const from = step.title || step.id;

  return (
    <fieldset className="processes__next">
      <legend>{t("doc.next")}</legend>
      {outgoing.length === 0 ? (
        <p className="page__muted">{t("doc.next.none")}</p>
      ) : (
        <ul className="processes__plain" aria-label={t("doc.next.list", { step: from })}>
          {outgoing.map(({ edge, index }) => (
            // Keyed by the edge's place and target, never by its label: typing a label must keep the field.
            <li key={`${index}:${edge.to}`} className="processes__row">
              <span className="processes__arrow">→ {name(edge.to)}</span>
              <Input
                size="sm"
                mono
                aria-label={t("doc.next.when", { from, to: name(edge.to) })}
                placeholder={t("doc.next.always")}
                value={edge.when ?? ""}
                onChange={(event) => onChange(labelEdge(spec, index, event.target.value))}
              />
              <Button
                variant="ghost"
                size="sm"
                icon={<Trash2 size={14} aria-hidden="true" />}
                aria-label={t("doc.next.remove", { from, to: name(edge.to) })}
                onClick={() => onChange(removeEdge(spec, index))}
              />
            </li>
          ))}
        </ul>
      )}
      {targets.length > 0 && (
        <div className="processes__row">
          <label className="vr-visually-hidden" htmlFor={`${id}-to`}>
            {t("doc.next.to", { step: from })}
          </label>
          <select
            id={`${id}-to`}
            className="processes__select"
            value={target}
            onChange={(event) => setTo(event.target.value)}
          >
            {targets.map((each) => (
              <option key={each.id} value={each.id}>
                {each.title || each.id}
              </option>
            ))}
          </select>
          <Input
            size="sm"
            mono
            aria-label={t("doc.next.newWhen", { step: from })}
            placeholder={t("doc.next.always")}
            value={when}
            onChange={(event) => setWhen(event.target.value)}
          />
          <Button
            size="sm"
            icon={<Plus size={14} aria-hidden="true" />}
            disabled={target === ""}
            onClick={() => {
              const label = when.trim();
              onChange(
                addEdge(spec, { from: step.id, to: target, ...(label === "" ? {} : { when: label }) }),
              );
              setWhen("");
            }}
          >
            {t("doc.next.add")}
          </Button>
        </div>
      )}
    </fieldset>
  );
}
