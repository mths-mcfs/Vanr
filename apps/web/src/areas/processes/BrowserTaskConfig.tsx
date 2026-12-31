import { Callout, Checkbox, Field } from "@vanr/ui";
import { useMessages } from "../../i18n/react.tsx";
import { TextOrBindingField } from "./BindingInputEditor.tsx";
import { ChoiceField, NumberField, TextField } from "./fields.tsx";
import {
  BROWSER_TASK_ACTIONS,
  type BrowserTaskAction,
  type ProcessSpec,
  type ProcessStep,
  upstreamStepIds,
  type ValueBinding,
  withStepBindingContext,
} from "./spec.ts";

type BrowserTaskStep = Extract<ProcessStep, { kind: "browser_task" }>;

const SECOND_MS = 1000;
const SELECTOR_ACTIONS = new Set<BrowserTaskAction>([
  "read",
  "click",
  "fill",
  "select",
  "check",
  "press",
  "scroll",
  "upload",
]);
const TEXT_ACTIONS = new Set<BrowserTaskAction>(["fill", "select", "upload"]);

function withOptional<C extends object, K extends string, V>(config: C, key: K, value: V | undefined | "") {
  const { [key]: _drop, ...rest } = config as Record<string, unknown>;
  return (value === undefined || value === "" ? rest : { ...rest, [key]: value }) as C;
}

const toSeconds = (ms: number | undefined) =>
  ms === undefined ? undefined : Math.round((ms / SECOND_MS) * 100) / 100;

export function BrowserTaskConfig({
  spec,
  step,
  legacySteps,
  onChange,
}: {
  spec: ProcessSpec;
  step: BrowserTaskStep;
  legacySteps: readonly string[];
  onChange: (step: ProcessStep, promote?: boolean) => void;
}) {
  const t = useMessages("processes");
  const allowBindings = legacySteps.length === 0;
  const upstreamSteps = upstreamStepIds(spec, step.id).map((id) => ({
    id,
    title: spec.steps.find((each) => each.id === id)?.title || id,
  }));

  const updateConfig = (nextConfig: BrowserTaskStep["config"], addContextStep?: string, promote = false) => {
    const next: BrowserTaskStep = { ...step, config: nextConfig };
    onChange(addContextStep ? withStepBindingContext(next, addContextStep) : next, promote);
  };

  const updateBoundField = (
    field: "selector" | "text" | "key" | "instructions",
    nextValue: string | ValueBinding | undefined,
    addContextStep?: string,
    promote = false,
  ) => {
    updateConfig(withOptional(step.config, field, nextValue), addContextStep, promote);
  };

  const showSelector = SELECTOR_ACTIONS.has(step.config.action) || step.config.selector !== undefined;
  const showText = TEXT_ACTIONS.has(step.config.action) || step.config.text !== undefined;
  const showKey = step.config.action === "press" || step.config.key !== undefined;

  return (
    <>
      {!allowBindings && (
        <div className="processes__field-row">
          <Callout tone="warning" role="status">
            {t("binding.legacyV1Blocked", { steps: legacySteps.join(", ") })}
          </Callout>
        </div>
      )}
      <TextField
        label={t("field.browserProfileId")}
        hint={t("field.browserProfileId.hint")}
        mono
        value={step.config.profileId}
        onChange={(profileId) => updateConfig({ ...step.config, profileId })}
      />
      <ChoiceField
        label={t("field.browserAction")}
        value={step.config.action}
        options={BROWSER_TASK_ACTIONS.map((value) => ({ value, label: t(`browserAction.${value}`) }))}
        onChange={(action) => updateConfig({ ...step.config, action })}
      />
      <TextOrBindingField
        label={t("field.browserUrl")}
        hint={t("field.browserUrl.hint")}
        mono
        allowBindings={allowBindings}
        emptyStepsHint={t("binding.step.noneUpstream")}
        value={step.config.url}
        steps={upstreamSteps}
        onChange={(url, addContextStep, promote) =>
          updateConfig({ ...step.config, url: url ?? "" }, addContextStep, promote)
        }
      />
      {showSelector && (
        <TextOrBindingField
          label={t("field.browserSelector")}
          hint={t("field.browserSelector.hint")}
          mono
          optional
          allowBindings={allowBindings}
          emptyStepsHint={t("binding.step.noneUpstream")}
          value={step.config.selector}
          steps={upstreamSteps}
          onChange={(selector, addContextStep, promote) =>
            updateBoundField("selector", selector, addContextStep, promote)
          }
        />
      )}
      {showText && (
        <TextOrBindingField
          label={step.config.action === "upload" ? t("field.browserUploadPath") : t("field.browserText")}
          hint={
            step.config.action === "upload" ? t("field.browserUploadPath.hint") : t("field.browserText.hint")
          }
          mono={step.config.action === "upload"}
          optional
          allowBindings={allowBindings}
          emptyStepsHint={t("binding.step.noneUpstream")}
          value={step.config.text}
          steps={upstreamSteps}
          onChange={(text, addContextStep, promote) =>
            updateBoundField("text", text, addContextStep, promote)
          }
        />
      )}
      {showKey && (
        <TextOrBindingField
          label={t("field.browserKey")}
          hint={t("field.browserKey.hint")}
          mono
          optional
          allowBindings={allowBindings}
          emptyStepsHint={t("binding.step.noneUpstream")}
          value={step.config.key}
          steps={upstreamSteps}
          onChange={(key, addContextStep, promote) => updateBoundField("key", key, addContextStep, promote)}
        />
      )}
      <TextOrBindingField
        label={t("field.browserInstructions")}
        hint={t("field.browserInstructions.hint")}
        multiline
        optional
        allowBindings={allowBindings}
        emptyStepsHint={t("binding.step.noneUpstream")}
        value={step.config.instructions}
        steps={upstreamSteps}
        onChange={(instructions, addContextStep, promote) =>
          updateBoundField("instructions", instructions, addContextStep, promote)
        }
      />
      <NumberField
        label={t("field.browserTimeoutS")}
        hint={t("field.browserTimeoutS.hint")}
        min={1}
        max={600}
        value={toSeconds(step.config.timeoutMs)}
        onChange={(seconds) =>
          updateConfig(
            withOptional(
              step.config,
              "timeoutMs",
              seconds === undefined ? undefined : Math.round(seconds * SECOND_MS),
            ),
          )
        }
      />
      <Field label={t("field.browserOptions")}>
        <Checkbox
          label={t("field.browserHeaded")}
          checked={step.config.headed === true}
          onCheckedChange={(checked) =>
            updateConfig(withOptional(step.config, "headed", checked === true ? true : undefined))
          }
        />
        <Checkbox
          label={t("field.browserSubmits")}
          checked={step.config.submits === true}
          onCheckedChange={(checked) =>
            updateConfig(withOptional(step.config, "submits", checked === true ? true : undefined))
          }
        />
        <Checkbox
          label={t("field.browserIrreversible")}
          checked={step.config.irreversible === true}
          onCheckedChange={(checked) =>
            updateConfig(withOptional(step.config, "irreversible", checked === true ? true : undefined))
          }
        />
      </Field>
    </>
  );
}
