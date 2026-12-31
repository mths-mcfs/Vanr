import { Button, Field, Input } from "@vanr/ui";
import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { useMessages } from "../../i18n/react.tsx";
import { ChoiceField, TextField } from "./fields.tsx";
import {
  isBindingCandidate,
  type ProcessSpec,
  type ProcessStep,
  upstreamStepIds,
  type ValueBinding,
} from "./spec.ts";

export type BindingMode = "literal" | "fromInput" | "fromStep";

const BINDING_MODES: readonly BindingMode[] = ["literal", "fromInput", "fromStep"];
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const NUMBER_TEXT = /^-?(0|[1-9]\d*)(\.\d+)?$/;

export function bindingModeOf(value: unknown): BindingMode {
  if (!isBindingCandidate(value)) return "literal";
  return Object.hasOwn(value, "fromStep") ? "fromStep" : "fromInput";
}

function formatLiteral(value: unknown): string {
  if (value === undefined) return "";
  return typeof value === "string" ? value : JSON.stringify(value);
}

function parseLiteral(raw: string, allowEmpty: boolean): { ok: true; value: unknown } | { ok: false } {
  const trimmed = raw.trim();
  if (raw === "") return { ok: true, value: allowEmpty ? undefined : "" };
  if (trimmed === "true") return { ok: true, value: true };
  if (trimmed === "false") return { ok: true, value: false };
  if (trimmed === "null") return { ok: true, value: null };
  if (NUMBER_TEXT.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return { ok: true, value: num };
  }
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return { ok: true, value: JSON.parse(trimmed) };
    } catch {
      return { ok: false };
    }
  }
  return { ok: true, value: raw };
}

function withBindingDefault(binding: ValueBinding, defaultValue: unknown): ValueBinding {
  const { default: _drop, ...rest } = binding;
  return defaultValue === undefined
    ? (rest as ValueBinding)
    : ({ ...rest, default: defaultValue } as ValueBinding);
}

function LiteralValueField({
  label,
  value,
  allowEmpty = false,
  onChange,
}: {
  label: string;
  value: unknown;
  allowEmpty?: boolean;
  onChange: (next: unknown) => void;
}) {
  const t = useMessages("processes");
  const [text, setText] = useState(() => formatLiteral(value));
  const [shown, setShown] = useState(value);
  const [invalid, setInvalid] = useState(false);

  if (shown !== value) {
    setShown(value);
    const formatted = formatLiteral(value);
    if (formatted !== text) {
      setText(formatted);
      setInvalid(false);
    }
  }

  return (
    <Field label={label} error={invalid ? t("binding.json.invalid") : undefined}>
      <Input
        mono={typeof value !== "string" && value !== undefined}
        value={text}
        onChange={(event) => {
          const raw = event.target.value;
          setText(raw);
          const parsed = parseLiteral(raw, allowEmpty);
          if (parsed.ok) {
            setInvalid(false);
            onChange(parsed.value);
          } else {
            setInvalid(true);
          }
        }}
      />
    </Field>
  );
}

function BindingSourceFields({
  field,
  mode,
  binding,
  steps,
  emptyStepsHint,
  textDefault,
  onChange,
}: {
  field: string;
  mode: "fromInput" | "fromStep";
  binding: ValueBinding;
  steps: readonly { id: string; title: string }[];
  emptyStepsHint?: string;
  textDefault: boolean;
  onChange: (next: ValueBinding, stepId?: string) => void;
}) {
  const t = useMessages("processes");
  const currentStep = binding.fromStep ?? "";
  const stepOptions = [
    ...(currentStep === "" ? [{ value: "", label: t("binding.step.choose") }] : []),
    ...(currentStep !== "" && !steps.some((step) => step.id === currentStep)
      ? [{ value: currentStep, label: currentStep }]
      : []),
    ...steps.map((step) => ({ value: step.id, label: step.title || step.id })),
  ];
  const emitDefault = (def: unknown) =>
    onChange(withBindingDefault(binding, def), mode === "fromStep" ? currentStep || undefined : undefined);

  return (
    <>
      {mode === "fromInput" ? (
        <TextField
          label={t("binding.fromInputFor", { field })}
          hint={t("binding.path.hint")}
          mono
          value={binding.fromInput ?? ""}
          onChange={(fromInput) => onChange(withBindingDefault({ fromInput }, binding.default))}
        />
      ) : (
        <>
          <ChoiceField
            label={t("binding.fromStepFor", { field })}
            hint={steps.length === 0 ? emptyStepsHint : undefined}
            value={currentStep}
            options={stepOptions}
            onChange={(fromStep) =>
              onChange(
                withBindingDefault({ fromStep, path: binding.path ?? "" }, binding.default),
                fromStep || undefined,
              )
            }
          />
          <TextField
            label={t("binding.pathFor", { field })}
            hint={t("binding.path.hint")}
            mono
            value={binding.path ?? ""}
            onChange={(path) =>
              onChange(
                withBindingDefault({ fromStep: currentStep, path }, binding.default),
                currentStep || undefined,
              )
            }
          />
        </>
      )}
      {textDefault ? (
        <TextField
          label={t("binding.defaultFor", { field })}
          value={typeof binding.default === "string" ? binding.default : ""}
          onChange={(def) => emitDefault(def.trim() === "" ? undefined : def)}
        />
      ) : (
        <LiteralValueField
          label={t("binding.defaultFor", { field })}
          value={binding.default}
          allowEmpty
          onChange={emitDefault}
        />
      )}
    </>
  );
}

export function TextOrBindingField({
  label,
  value,
  optional = false,
  multiline = false,
  steps,
  onChange,
}: {
  label: string;
  value: string | ValueBinding | undefined;
  optional?: boolean;
  multiline?: boolean;
  steps: readonly { id: string; title: string }[];
  onChange: (next: string | ValueBinding | undefined) => void;
}) {
  const t = useMessages("processes");
  const mode = bindingModeOf(value);
  const binding = isBindingCandidate(value) ? (value as ValueBinding) : null;

  const switchMode = (nextMode: BindingMode) => {
    if (nextMode === mode) return;
    if (nextMode === "literal") {
      const fallback = typeof binding?.default === "string" ? binding.default : "";
      onChange(optional && fallback === "" ? undefined : fallback);
    } else if (nextMode === "fromInput") {
      onChange({ fromInput: "" });
    } else {
      onChange({ fromStep: steps[0]?.id ?? "", path: "" });
    }
  };

  return (
    <div className="processes__field-row processes__form">
      <ChoiceField
        label={t("binding.modeFor", { field: label })}
        value={mode}
        options={BINDING_MODES.map((each) => ({ value: each, label: t(`binding.mode.${each}`) }))}
        onChange={switchMode}
      />
      {mode === "literal" ? (
        <TextField
          label={label}
          multiline={multiline}
          value={typeof value === "string" ? value : ""}
          onChange={(next) => onChange(optional && next.trim() === "" ? undefined : next)}
        />
      ) : (
        binding !== null && (
          <BindingSourceFields
            field={label}
            mode={mode}
            binding={binding}
            steps={steps}
            textDefault
            onChange={(next) => onChange(next)}
          />
        )
      )}
    </div>
  );
}

export function BindingInputEditor({
  spec,
  step,
  value,
  readOnly = false,
  onChange,
}: {
  spec: ProcessSpec;
  step: ProcessStep;
  value: Record<string, unknown> | undefined;
  readOnly?: boolean;
  onChange: (nextInput: Record<string, unknown> | undefined, addContextStep?: string) => void;
}) {
  const t = useMessages("processes");
  const [newKey, setNewKey] = useState("");
  const entries = Object.entries(value ?? {});
  const upstreamSteps = upstreamStepIds(spec, step.id).map((id) => ({
    id,
    title: spec.steps.find((each) => each.id === id)?.title || id,
  }));

  const setField = (key: string, nextValue: unknown, addContextStep?: string) => {
    onChange({ ...(value ?? {}), [key]: nextValue }, addContextStep);
  };

  const removeField = (key: string) => {
    if (value === undefined) return;
    const { [key]: _drop, ...rest } = value;
    onChange(Object.keys(rest).length === 0 ? undefined : rest);
  };

  const trimmedKey = newKey.trim();
  const canAdd =
    trimmedKey.length >= 1 &&
    trimmedKey.length <= 64 &&
    !FORBIDDEN_KEYS.has(trimmedKey) &&
    !(value !== undefined && Object.hasOwn(value, trimmedKey));

  const addField = () => {
    if (!canAdd) return;
    setField(trimmedKey, "");
    setNewKey("");
  };

  return (
    <div className="processes__form">
      <div className="processes__field-row">
        <p className="processes__code-label">{t("field.input")}</p>
        <p className="processes__hint">{t("binding.input.hint")}</p>
      </div>
      {entries.length === 0 ? (
        <p className="processes__field-row processes__hint">{t("binding.input.empty")}</p>
      ) : (
        <ul className="processes__step-rows" aria-label={t("binding.input.list")}>
          {entries.map(([key, entryValue]) => {
            const mode = bindingModeOf(entryValue);
            const binding = isBindingCandidate(entryValue) ? (entryValue as ValueBinding) : null;
            const switchMode = (nextMode: BindingMode) => {
              if (nextMode === mode) return;
              if (nextMode === "literal") setField(key, binding?.default ?? "");
              else if (nextMode === "fromInput") setField(key, { fromInput: key });
              else {
                const firstUpstream = upstreamSteps[0]?.id ?? "";
                setField(key, { fromStep: firstUpstream, path: "" }, firstUpstream || undefined);
              }
            };

            return (
              <li key={key} className="processes__field-row processes__form">
                <div className="processes__id-row">
                  <code className="processes__id">{key}</code>
                  {!readOnly && (
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={<Trash2 size={14} aria-hidden="true" />}
                      aria-label={t("binding.field.remove", { field: key })}
                      onClick={() => removeField(key)}
                    />
                  )}
                </div>
                <ChoiceField
                  label={t("binding.modeFor", { field: key })}
                  value={mode}
                  options={BINDING_MODES.map((each) => ({ value: each, label: t(`binding.mode.${each}`) }))}
                  onChange={switchMode}
                />
                {mode === "literal" ? (
                  <LiteralValueField
                    label={t("binding.valueFor", { field: key })}
                    value={entryValue}
                    onChange={(next) => setField(key, next)}
                  />
                ) : (
                  binding !== null && (
                    <BindingSourceFields
                      field={key}
                      mode={mode}
                      binding={binding}
                      steps={upstreamSteps}
                      emptyStepsHint={t("binding.step.noneUpstream")}
                      textDefault={false}
                      onChange={(next, stepId) => setField(key, next, stepId)}
                    />
                  )
                )}
              </li>
            );
          })}
        </ul>
      )}
      {!readOnly && (
        <div className="processes__field-row processes__add-step">
          <Field label={t("binding.field.name")}>
            <Input
              mono
              maxLength={64}
              placeholder={t("binding.field.placeholder")}
              value={newKey}
              onChange={(event) => setNewKey(event.target.value)}
            />
          </Field>
          <Button
            variant="quiet"
            icon={<Plus size={16} aria-hidden="true" />}
            disabled={!canAdd}
            onClick={addField}
          >
            {t("binding.field.add")}
          </Button>
        </div>
      )}
    </div>
  );
}
