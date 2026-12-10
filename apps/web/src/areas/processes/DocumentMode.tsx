// The document view of a spec, as groups of rows: what the process is, what starts it, and its steps in the
// spec's order, each a row that opens the step on its own (`StepView`) with what it does, what it reads and where
// it goes next. Every change goes straight to the working copy, and what keeps the process from being published
// shows on the step it is about. For a person who may not change the process every control is disabled and
// nothing offers to add.
import type { SectorTone } from "@vanr/ui";
import { Button, Group, GroupActions, IdentityRow, Input, Row, SwitchRow, Tile } from "@vanr/ui";
import {
  ArrowDown,
  ArrowUp,
  Braces,
  GitFork,
  Hourglass,
  type LucideIcon,
  MessagesSquare,
  PencilLine,
  Plug,
  Plus,
  Radio,
  ShieldCheck,
  Sparkles,
  Table2,
  Trash2,
  UserCheck,
} from "lucide-react";
import { type ReactElement, useId, useState } from "react";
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

/** The glyph of each kind of step, on its tile. */
const KIND_ICON: Record<StepKind, LucideIcon> = {
  deterministic_code: Braces,
  query_base: Table2,
  agent_task: Sparkles,
  fan_out: GitFork,
  business_ci: ShieldCheck,
  debate_check: MessagesSquare,
  wait_duration: Hourglass,
  wait_event: Radio,
  wait_decision: UserCheck,
  connector_action: Plug,
  mutate_workspace: PencilLine,
};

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
  readOnly,
  stepLink,
  onChange,
}: {
  workspaceId: string;
  sectorId: string;
  spec: ProcessSpec;
  issues: readonly ProcessSpecIssue[];
  /** For a person who may not change the process: shown, not edited, and no drafter. */
  readOnly: boolean;
  /** The link that opens a step on its own. */
  stepLink: (id: string) => ReactElement;
  onChange: (spec: ProcessSpec) => void;
}) {
  const t = useMessages("processes");
  const make = useStepMaker();
  const [kind, setKind] = useState<StepKind>("agent_task");
  const [drafting, setDrafting] = useState(false);
  const byStep = issuesByStep(issues, spec);
  const general = issues.filter((issue) => issue.stepIds.length === 0 && issue.path?.[0] !== "steps");
  const kindOptions = STEP_KINDS.map((value) => ({ value, label: t(`kind.${value}`) }));

  const replaceWithDraft = (draft: Draft) => {
    onChange({ ...draft.spec, name: spec.name });
    setDrafting(false);
  };

  // The steps stay outside the disabled fieldset: a reader still opens each one to read it.
  return (
    <div className="processes__document">
      <fieldset className="processes__document" disabled={readOnly}>
        <Group role="group" aria-label={t("doc.about")} className="processes__fields">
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
            <Row
              kind="property"
              title={t("doc.drafter")}
              value={drafting ? t("doc.drafter.close") : undefined}
              trailing={drafting ? null : "chevron"}
              onClick={() => setDrafting((open) => !open)}
            />
          )}
          {!readOnly && drafting && (
            <div className="processes__field-row">
              <p className="processes__hint">{t("doc.drafter.hint")}</p>
              <Drafter
                workspaceId={workspaceId}
                sectorId={sectorId}
                keepLabel={t("doc.drafter.replace")}
                onKeep={replaceWithDraft}
              />
            </div>
          )}
        </Group>

        <Group label={t("doc.triggers")} className="processes__fields">
          {spec.triggers.map((trigger, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: triggers have no id; their place is who they are.
            <div key={index} className="processes__field-row processes__trigger">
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
              {!readOnly && (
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
              )}
            </div>
          ))}
          {!readOnly && (
            <GroupActions>
              <Button
                variant="quiet"
                icon={<Plus size={16} aria-hidden="true" />}
                onClick={() => onChange(setTriggers(spec, [...spec.triggers, newTrigger("manual")]))}
              >
                {t("doc.trigger.add")}
              </Button>
            </GroupActions>
          )}
        </Group>
      </fieldset>

      <Group label={t("doc.steps")} className="processes__fields">
        {spec.steps.length === 0 ? (
          <p className="processes__field-row processes__hint">
            {readOnly ? t("doc.steps.none") : t("doc.steps.empty")}
          </p>
        ) : (
          <ol className="processes__step-rows" aria-label={t("doc.steps.list")}>
            {spec.steps.map((step, index) => {
              const lacks = byStep.get(step.id)?.length ?? 0;
              return (
                <li key={step.id} className="vr-group__item">
                  <Row
                    leading={<span className="processes__step-n">{index + 1}</span>}
                    title={step.title || step.id}
                    detail={t(`kind.${step.kind}`)}
                    value={
                      lacks > 0
                        ? t("doc.step.lacks", { count: lacks })
                        : step.id === spec.entry
                          ? t("doc.entryMark")
                          : undefined
                    }
                    valueTone={lacks > 0 ? "strong" : "muted"}
                    link={stepLink(step.id)}
                  />
                </li>
              );
            })}
          </ol>
        )}
        {!readOnly && spec.steps.length > 0 && (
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
        {general.length > 0 && (
          <div className="processes__issues-row">
            <IssueList issues={general} label={t("doc.issues")} />
          </div>
        )}
        {!readOnly && (
          <div className="processes__field-row processes__add-step">
            <ChoiceField label={t("doc.addKind")} value={kind} options={kindOptions} onChange={setKind} />
            <Button
              variant="quiet"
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
      </Group>
    </div>
  );
}

/** One step on its own: what it is, how it is set up, what it reads and where the process goes after it. */
export function StepView({
  spec,
  step,
  issues,
  tone,
  readOnly,
  onChange,
  onRemove,
}: {
  spec: ProcessSpec;
  step: ProcessStep;
  issues: readonly ProcessSpecIssue[];
  /** The sector's tone, on the step's tile. */
  tone: SectorTone;
  readOnly: boolean;
  onChange: (spec: ProcessSpec) => void;
  /** The step was removed: the spec without it. */
  onRemove: (spec: ProcessSpec) => void;
}) {
  const t = useMessages("processes");
  const make = useStepMaker();
  const kindOptions = STEP_KINDS.map((value) => ({ value, label: t(`kind.${value}`) }));
  const index = spec.steps.findIndex((each) => each.id === step.id);
  const name = step.title || step.id;
  const update = (next: ProcessStep) => onChange(replaceStep(spec, step.id, next));
  const others = spec.steps.filter((each) => each.id !== step.id);
  const reads = step.context?.steps ?? [];
  const toggleRead = (id: string, on: boolean) =>
    update(withReads(step, on ? [...reads, id] : reads.filter((read) => read !== id)));

  return (
    <fieldset className="processes__document" disabled={readOnly}>
      <section className="processes__step" aria-label={name}>
        <Group className="processes__fields">
          <IdentityRow
            nameAs="h1"
            tile={<Tile tone={tone} icon={KIND_ICON[step.kind]} />}
            name={name}
            description={t("doc.step.place", {
              n: index + 1,
              count: spec.steps.length,
              kind: t(`kind.${step.kind}`),
            })}
            value={step.id === spec.entry ? t("doc.entryMark") : undefined}
            trailing={
              readOnly ? null : (
                <span className="processes__step-tools">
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
                    onClick={() => onRemove(removeStep(spec, step.id))}
                  />
                </span>
              )
            }
          />
          {issues.length > 0 && (
            <div className="processes__issues-row">
              <IssueList issues={issues} label={t("doc.step.issues", { step: name })} />
            </div>
          )}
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
          <div className="processes__field-row processes__id-row">
            <span>{t("doc.step.id")}</span>
            <code className="processes__id">{step.id}</code>
          </div>
        </Group>

        <Group label={t("doc.step.setup")} className="processes__fields">
          <StepConfig step={step} onChange={update} />
        </Group>

        {others.length > 0 && (
          <Group label={t("doc.step.reads")}>
            {others.map((other) => (
              <SwitchRow
                key={other.id}
                title={other.title || other.id}
                checked={reads.includes(other.id)}
                disabled={readOnly}
                onCheckedChange={(checked) => toggleRead(other.id, checked)}
              />
            ))}
          </Group>
        )}

        <Transitions spec={spec} step={step} readOnly={readOnly} onChange={onChange} />
      </section>
    </fieldset>
  );
}

/** Where a step goes next: its outgoing edges, each with the outcome that takes it. */
function Transitions({
  spec,
  step,
  readOnly,
  onChange,
}: {
  spec: ProcessSpec;
  step: ProcessStep;
  readOnly: boolean;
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
    <Group label={t("doc.next")} className="processes__fields">
      {outgoing.length === 0 ? (
        <p className="processes__field-row processes__hint">{t("doc.next.none")}</p>
      ) : (
        <ul className="processes__edge-rows" aria-label={t("doc.next.list", { step: from })}>
          {outgoing.map(({ edge, index }) => (
            // Keyed by the edge's place and target, never by its label: typing a label must keep the field.
            <li key={`${index}:${edge.to}`} className="processes__field-row processes__edge">
              <span className="processes__arrow">→ {name(edge.to)}</span>
              <Input
                size="sm"
                mono
                aria-label={t("doc.next.when", { from, to: name(edge.to) })}
                placeholder={t("doc.next.always")}
                value={edge.when ?? ""}
                onChange={(event) => onChange(labelEdge(spec, index, event.target.value))}
              />
              {!readOnly && (
                <Button
                  variant="ghost"
                  size="sm"
                  icon={<Trash2 size={14} aria-hidden="true" />}
                  aria-label={t("doc.next.remove", { from, to: name(edge.to) })}
                  onClick={() => onChange(removeEdge(spec, index))}
                />
              )}
            </li>
          ))}
        </ul>
      )}
      {!readOnly && targets.length > 0 && (
        <div className="processes__field-row processes__edge">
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
            variant="quiet"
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
    </Group>
  );
}
