// What each kind of step is set up with, as form fields. Every field writes straight into the step's config; an
// optional field left empty is taken out of the config rather than kept empty. A step that asks a model (a task, a
// policy check, a debate) may name its own model; left on the sector's, the sector's execution profile picks it.
// A step runs on its sector, never on an agent: an `agentId` an older spec still carries is kept as it is and never
// offered.
import { useApiQuery } from "@vanr/client/react";
import { useMessages } from "../../i18n/react.tsx";
import { ChoiceField, IdListField, JsonField, NumberField, TextField } from "./fields.tsx";
import { EFFECT_CLASSES, MUTATE_OPERATIONS, MUTATE_TARGETS, type ProcessStep } from "./spec.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 3600_000;

/** The config with `key` set, or without it when the value is empty. */
function withOptional<C extends object, K extends string, V>(config: C, key: K, value: V | undefined | "") {
  const { [key]: _drop, ...rest } = config as Record<string, unknown>;
  return (
    value === undefined || value === "" || (Array.isArray(value) && value.length === 0)
      ? rest
      : { ...rest, [key]: value }
  ) as C;
}

/** The choice that leaves the model to the sector's execution profile. */
const SECTOR_MODEL = "";

/** The step with its model set, or without one; the rest of its model profile (effort, tokens) stays. */
function withModel(step: ProcessStep, model: string): ProcessStep {
  const { model: _drop, ...profile } = step.model ?? {};
  const next = model === SECTOR_MODEL ? profile : { ...profile, model };
  const { model: _old, ...rest } = step;
  return (Object.keys(next).length === 0 ? rest : { ...rest, model: next }) as ProcessStep;
}

/** The step's own model: the ones the workspace can run, and the one it names even when no longer offered. */
function ModelField({ step, onChange }: { step: ProcessStep; onChange: (step: ProcessStep) => void }) {
  const t = useMessages("processes");
  const models = useApiQuery("listModels", {}).data?.models ?? [];
  const saved = step.model?.model ?? SECTOR_MODEL;
  const runnable = models.filter((each) => each.available);
  const options = [
    { value: SECTOR_MODEL, label: t("field.model.sector") },
    ...(saved !== SECTOR_MODEL && !runnable.some((each) => each.id === saved)
      ? [{ value: saved, label: models.find((each) => each.id === saved)?.label ?? saved }]
      : []),
    ...runnable.map((each) => ({ value: each.id, label: each.label })),
  ];
  return (
    <ChoiceField
      label={t("field.model")}
      hint={t("field.model.hint")}
      value={saved}
      options={options}
      onChange={(model) => onChange(withModel(step, model))}
    />
  );
}

const toUnit = (ms: number, unit: number) => Math.round((ms / unit) * 100) / 100;

export function StepConfig({ step, onChange }: { step: ProcessStep; onChange: (step: ProcessStep) => void }) {
  const t = useMessages("processes");
  const badJson = t("field.json.invalid");
  switch (step.kind) {
    case "deterministic_code":
      return (
        <TextField
          label={t("field.source")}
          hint={t("field.source.hint")}
          multiline
          mono
          value={step.config.source}
          onChange={(source) => onChange({ ...step, config: { ...step.config, source } })}
        />
      );
    case "query_base":
      return (
        <>
          <TextField
            label={t("field.baseId")}
            mono
            value={step.config.baseId}
            onChange={(baseId) => onChange({ ...step, config: { ...step.config, baseId } })}
          />
          <TextField
            label={t("field.viewId")}
            mono
            value={step.config.viewId ?? ""}
            onChange={(viewId) => onChange({ ...step, config: withOptional(step.config, "viewId", viewId) })}
          />
          <NumberField
            label={t("field.limit")}
            min={1}
            max={1000}
            value={step.config.limit}
            onChange={(limit) => onChange({ ...step, config: withOptional(step.config, "limit", limit) })}
          />
        </>
      );
    case "agent_task":
      return (
        <>
          <TextField
            label={t("field.instructions")}
            multiline
            value={step.config.instructions}
            onChange={(instructions) => onChange({ ...step, config: { ...step.config, instructions } })}
          />
          <ModelField step={step} onChange={onChange} />
        </>
      );
    case "business_ci":
      return (
        <>
          <TextField
            label={t("field.action")}
            multiline
            value={step.config.action}
            onChange={(action) => onChange({ ...step, config: { ...step.config, action } })}
          />
          <IdListField
            label={t("field.policyPageIds")}
            hint={t("field.ids.hint")}
            value={step.config.policyPageIds}
            onChange={(policyPageIds) => onChange({ ...step, config: { ...step.config, policyPageIds } })}
          />
          <ModelField step={step} onChange={onChange} />
        </>
      );
    case "debate_check":
      return (
        <>
          <TextField
            label={t("field.question")}
            multiline
            value={step.config.question}
            onChange={(question) => onChange({ ...step, config: { ...step.config, question } })}
          />
          <IdListField
            label={t("field.sectorIds")}
            hint={t("field.ids.hint")}
            value={step.config.sectorIds ?? []}
            onChange={(sectorIds) =>
              onChange({ ...step, config: withOptional(step.config, "sectorIds", sectorIds) })
            }
          />
          <ModelField step={step} onChange={onChange} />
        </>
      );
    case "wait_duration":
      return (
        <NumberField
          label={t("field.durationMin")}
          min={1}
          value={toUnit(step.config.durationMs, MINUTE_MS)}
          onChange={(minutes) =>
            minutes !== undefined &&
            onChange({ ...step, config: { ...step.config, durationMs: minutes * MINUTE_MS } })
          }
        />
      );
    case "wait_event":
      return (
        <>
          <TextField
            label={t("field.event")}
            hint={t("field.event.hint")}
            mono
            value={step.config.event}
            onChange={(event) => onChange({ ...step, config: { ...step.config, event } })}
          />
          <JsonField
            label={t("field.match")}
            hint={t("field.match.hint")}
            error={badJson}
            value={step.config.match}
            onChange={(match) => onChange({ ...step, config: withOptional(step.config, "match", match) })}
          />
          <NumberField
            label={t("field.timeoutH")}
            min={1}
            value={toUnit(step.config.timeoutMs, HOUR_MS)}
            onChange={(hours) =>
              hours !== undefined &&
              onChange({ ...step, config: { ...step.config, timeoutMs: hours * HOUR_MS } })
            }
          />
        </>
      );
    case "wait_decision":
      return (
        <>
          <TextField
            label={t("field.question")}
            multiline
            value={step.config.question}
            onChange={(question) => onChange({ ...step, config: { ...step.config, question } })}
          />
          <NumberField
            label={t("field.timeoutH")}
            min={1}
            value={toUnit(step.config.timeoutMs, HOUR_MS)}
            onChange={(hours) =>
              hours !== undefined &&
              onChange({ ...step, config: { ...step.config, timeoutMs: hours * HOUR_MS } })
            }
          />
        </>
      );
    case "connector_action":
      return (
        <>
          <TextField
            label={t("field.service")}
            mono
            value={step.config.service}
            onChange={(service) => onChange({ ...step, config: { ...step.config, service } })}
          />
          <TextField
            label={t("field.connectorAction")}
            mono
            value={step.config.action}
            onChange={(action) => onChange({ ...step, config: { ...step.config, action } })}
          />
          <ChoiceField
            label={t("field.effect")}
            value={step.config.effect}
            options={EFFECT_CLASSES.map((value) => ({ value, label: t(`effect.${value}`) }))}
            onChange={(effect) => onChange({ ...step, config: { ...step.config, effect } })}
          />
          <JsonField
            label={t("field.input")}
            error={badJson}
            value={step.config.input}
            onChange={(input) => onChange({ ...step, config: withOptional(step.config, "input", input) })}
          />
        </>
      );
    case "mutate_workspace":
      return (
        <>
          <ChoiceField
            label={t("field.target")}
            value={step.config.target}
            options={MUTATE_TARGETS.map((value) => ({ value, label: t(`target.${value}`) }))}
            onChange={(target) => onChange({ ...step, config: { ...step.config, target } })}
          />
          <ChoiceField
            label={t("field.operation")}
            value={step.config.operation}
            options={MUTATE_OPERATIONS.map((value) => ({ value, label: t(`operation.${value}`) }))}
            onChange={(operation) => onChange({ ...step, config: { ...step.config, operation } })}
          />
          <JsonField
            label={t("field.input")}
            error={badJson}
            value={step.config.input}
            onChange={(input) => onChange({ ...step, config: withOptional(step.config, "input", input) })}
          />
        </>
      );
  }
}
