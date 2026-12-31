import { useApiQuery } from "@vanr/client/react";
import { SECTOR_WORKER_TOOLS, type SectorWorkerTool } from "@vanr/core/process-spec";
import { Callout, Checkbox, Field } from "@vanr/ui";
import { useMessages } from "../../i18n/react.tsx";
import { BindingInputEditor } from "./BindingInputEditor.tsx";
import { BrowserTaskConfig } from "./BrowserTaskConfig.tsx";
import { ChoiceField, IdListField, JsonField, NumberField, TextField } from "./fields.tsx";
import {
  collectBindings,
  EFFECT_CLASSES,
  isBindingCandidate,
  legacyBindingLiteralSteps,
  MUTATE_OPERATIONS,
  MUTATE_TARGETS,
  type ProcessSpec,
  type ProcessStep,
  runnerOfService,
  specUsesBindings,
  withStepBindingContext,
} from "./spec.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 3600_000;
const FAN_OUT_MODES = ["map", "orchestrate"] as const;
const FAN_OUT_ON_ITEM_ERROR = ["continue", "fail_fast"] as const;
const DEFAULT_ITEMS_PATH = "$.input.items";

function withOptional<C extends object, K extends string, V>(config: C, key: K, value: V | undefined | "") {
  const { [key]: _drop, ...rest } = config as Record<string, unknown>;
  return (
    value === undefined || value === "" || (Array.isArray(value) && value.length === 0)
      ? rest
      : { ...rest, [key]: value }
  ) as C;
}

const SECTOR_MODEL = "";

function withModel(step: ProcessStep, model: string): ProcessStep {
  const { model: _drop, ...profile } = step.model ?? {};
  const next = model === SECTOR_MODEL ? profile : { ...profile, model };
  const { model: _old, ...rest } = step;
  return (Object.keys(next).length === 0 ? rest : { ...rest, model: next }) as ProcessStep;
}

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

/** Read-only sector lookup tools an ephemeral worker (`agent_task` or `fan_out`) may opt into. */
function WorkerToolsField({
  value,
  onChange,
}: {
  value: readonly SectorWorkerTool[];
  onChange: (tools: SectorWorkerTool[]) => void;
}) {
  const t = useMessages("processes");
  const toggle = (tool: SectorWorkerTool, checked: boolean) => {
    const next = checked
      ? SECTOR_WORKER_TOOLS.filter((each) => each === tool || value.includes(each))
      : value.filter((each) => each !== tool);
    onChange(next);
  };
  return (
    <Field label={t("field.tools")} hint={t("field.tools.hint")}>
      {SECTOR_WORKER_TOOLS.map((tool) => (
        <Checkbox
          key={tool}
          label={t(`workerTool.${tool}`)}
          checked={value.includes(tool)}
          onCheckedChange={(checked) => toggle(tool, checked === true)}
        />
      ))}
    </Field>
  );
}

const toUnit = (ms: number, unit: number) => Math.round((ms / unit) * 100) / 100;

export function StepConfig({
  spec,
  step,
  readOnly = false,
  onChange,
}: {
  spec: ProcessSpec;
  step: ProcessStep;
  readOnly?: boolean;
  onChange: (step: ProcessStep, promote?: boolean) => void;
}) {
  const t = useMessages("processes");
  const badJson = t("field.json.invalid");
  const legacySteps = legacyBindingLiteralSteps(spec);
  const stepHasLegacyLiteral =
    !specUsesBindings(spec) &&
    (step.kind === "connector_action" || step.kind === "mutate_workspace") &&
    collectBindings(step.config.input).length > 0;
  const updateInput = (
    input: Record<string, unknown> | undefined,
    addContextStep?: string,
    promote = false,
  ) => {
    if (step.kind !== "connector_action" && step.kind !== "mutate_workspace") return;
    const next = { ...step, config: withOptional(step.config, "input", input) } as ProcessStep;
    onChange(addContextStep ? withStepBindingContext(next, addContextStep) : next, promote);
  };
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
          <WorkerToolsField
            value={step.config.tools ?? []}
            onChange={(tools) => onChange({ ...step, config: withOptional(step.config, "tools", tools) })}
          />
          <IdListField
            label={t("field.skills")}
            hint={t("field.skills.hint")}
            value={step.config.skills ?? []}
            onChange={(skills) => onChange({ ...step, config: withOptional(step.config, "skills", skills) })}
          />
          <NumberField
            label={t("field.maxTurns")}
            hint={t("field.maxTurns.hint")}
            min={1}
            max={8}
            value={step.config.maxTurns}
            onChange={(maxTurns) =>
              onChange({ ...step, config: withOptional(step.config, "maxTurns", maxTurns) })
            }
          />
          <ModelField step={step} onChange={onChange} />
        </>
      );
    case "fan_out":
      return (
        <>
          <ChoiceField
            label={t("field.fanOutMode")}
            value={step.config.mode}
            options={FAN_OUT_MODES.map((value) => ({ value, label: t(`fanOut.mode.${value}`) }))}
            onChange={(mode) => {
              if (mode === "orchestrate") {
                onChange({
                  ...step,
                  config: withOptional({ ...step.config, mode }, "itemsPath", undefined),
                });
              } else {
                const itemsPath = step.config.itemsPath?.trim() ? step.config.itemsPath : DEFAULT_ITEMS_PATH;
                onChange({ ...step, config: { ...step.config, mode, itemsPath } });
              }
            }}
          />
          {step.config.mode !== "orchestrate" && (
            <TextField
              label={t("field.itemsPath")}
              hint={t("field.itemsPath.hint")}
              mono
              value={step.config.itemsPath ?? ""}
              onChange={(itemsPath) =>
                onChange({
                  ...step,
                  config: withOptional(
                    step.config,
                    "itemsPath",
                    itemsPath.trim() === "" ? undefined : itemsPath,
                  ),
                })
              }
            />
          )}
          <TextField
            label={t("field.instructions")}
            multiline
            value={step.config.instructions}
            onChange={(instructions) => onChange({ ...step, config: { ...step.config, instructions } })}
          />
          <WorkerToolsField
            value={step.config.tools ?? []}
            onChange={(tools) => onChange({ ...step, config: withOptional(step.config, "tools", tools) })}
          />
          <IdListField
            label={t("field.skills")}
            hint={t("field.skills.hint")}
            value={step.config.skills ?? []}
            onChange={(skills) => onChange({ ...step, config: withOptional(step.config, "skills", skills) })}
          />
          <NumberField
            label={t("field.maxTurns")}
            hint={t("field.maxTurns.hint")}
            min={1}
            max={8}
            value={step.config.maxTurns}
            onChange={(maxTurns) =>
              onChange({ ...step, config: withOptional(step.config, "maxTurns", maxTurns) })
            }
          />
          <NumberField
            label={t("field.maxConcurrency")}
            hint={t("field.maxConcurrency.hint")}
            min={1}
            max={50}
            value={step.config.maxConcurrency}
            onChange={(maxConcurrency) =>
              onChange({ ...step, config: withOptional(step.config, "maxConcurrency", maxConcurrency) })
            }
          />
          <NumberField
            label={t("field.maxItems")}
            hint={t("field.maxItems.hint")}
            min={1}
            max={100}
            value={step.config.maxItems}
            onChange={(maxItems) =>
              onChange({ ...step, config: withOptional(step.config, "maxItems", maxItems) })
            }
          />
          <ChoiceField
            label={t("field.onItemError")}
            value={step.config.onItemError ?? "continue"}
            options={FAN_OUT_ON_ITEM_ERROR.map((value) => ({
              value,
              label: t(`fanOut.onItemError.${value}`),
            }))}
            onChange={(onItemError) => onChange({ ...step, config: { ...step.config, onItemError } })}
          />
          <TextField
            label={t("field.reduceInstructions")}
            hint={t("field.reduceInstructions.hint")}
            multiline
            value={step.config.reduceInstructions ?? ""}
            onChange={(reduceInstructions) =>
              onChange({
                ...step,
                config: withOptional(
                  step.config,
                  "reduceInstructions",
                  reduceInstructions.trim() === "" ? undefined : reduceInstructions,
                ),
              })
            }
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
          {runnerOfService(step.config.service) !== null ||
          stepHasLegacyLiteral ||
          (specUsesBindings(spec) && isBindingCandidate(step.config.input)) ? (
            <>
              {stepHasLegacyLiteral && (
                <div className="processes__field-row">
                  <Callout tone="warning" role="status">
                    {t("binding.legacyV1Step")}
                  </Callout>
                </div>
              )}
              <JsonField
                label={t("field.input")}
                error={badJson}
                value={step.config.input}
                onChange={(input) => onChange({ ...step, config: withOptional(step.config, "input", input) })}
              />
            </>
          ) : (
            <BindingInputEditor
              spec={spec}
              step={step}
              value={step.config.input}
              readOnly={readOnly}
              legacySteps={legacySteps}
              onChange={updateInput}
            />
          )}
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
          {stepHasLegacyLiteral || (specUsesBindings(spec) && isBindingCandidate(step.config.input)) ? (
            <>
              {stepHasLegacyLiteral && (
                <div className="processes__field-row">
                  <Callout tone="warning" role="status">
                    {t("binding.legacyV1Step")}
                  </Callout>
                </div>
              )}
              <JsonField
                label={t("field.input")}
                error={badJson}
                value={step.config.input}
                onChange={(input) => onChange({ ...step, config: withOptional(step.config, "input", input) })}
              />
            </>
          ) : (
            <BindingInputEditor
              spec={spec}
              step={step}
              value={step.config.input}
              readOnly={readOnly}
              legacySteps={legacySteps}
              onChange={updateInput}
            />
          )}
        </>
      );
    case "browser_task":
      return <BrowserTaskConfig spec={spec} step={step} legacySteps={legacySteps} onChange={onChange} />;
  }
}
