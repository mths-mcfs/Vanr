import { Button, Callout, Field, Input, Textarea } from "@vanr/ui";
import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { useMessages } from "../../i18n/react.tsx";
import { ChoiceField, TextField } from "./fields.tsx";
import {
  isBindingCandidate,
  type ProcessSpec,
  type ProcessStep,
  specUsesBindings,
  upstreamStepIds,
  type ValueBinding,
} from "./spec.ts";

export type BindingMode = "literal" | "fromInput" | "fromStep";
type LiteralFormat = "text" | "json";

const BINDING_MODES: readonly BindingMode[] = ["literal", "fromInput", "fromStep"];
const LITERAL_FORMATS: readonly LiteralFormat[] = ["text", "json"];
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype", "fromInput", "fromStep"]);
const JSON_TOKENS = /"(?:\\.|[^"\\])*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
const NUM_PARTS = /^-?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

export function bindingModeOf(value: unknown): BindingMode {
  if (!isBindingCandidate(value)) return "literal";
  return Object.hasOwn(value, "fromStep") ? "fromStep" : "fromInput";
}

function hasUnsafeIntegerToken(raw: string): boolean {
  for (const match of raw.matchAll(JSON_TOKENS)) {
    const token = match[0];
    if (token.startsWith('"')) continue;
    const parts = NUM_PARTS.exec(token);
    if (parts === null) continue;
    const frac = parts[2] ?? "";
    const exp = parts[3] === undefined ? 0 : Number(parts[3]);
    const trimmed = `${parts[1] ?? ""}${frac}`.replace(/^0+/, "");
    if (trimmed === "") continue;
    const digits = trimmed.replace(/0+$/, "");
    const scale = exp - frac.length + (trimmed.length - digits.length);
    if (scale < 0) continue;
    if (!Number.isSafeInteger(scale) || digits.length + scale > 17) return true;
    const exact = BigInt(`${digits}${"0".repeat(scale)}`);
    if (exact > MAX_SAFE_BIGINT) return true;
  }
  return false;
}

function hasUnsafeNumber(value: unknown): boolean {
  if (typeof value === "number") {
    return !Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value));
  }
  if (Array.isArray(value)) return value.some(hasUnsafeNumber);
  if (typeof value === "object" && value !== null) return Object.values(value).some(hasUnsafeNumber);
  return false;
}

function parseJsonStrict(raw: string): { ok: true; value: unknown } | { ok: false } {
  if (hasUnsafeIntegerToken(raw)) return { ok: false };
  try {
    const value: unknown = JSON.parse(raw);
    if (hasUnsafeNumber(value)) return { ok: false };
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === undefined || b === undefined) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function withBindingDefault(binding: ValueBinding, defaultValue: unknown): ValueBinding {
  const { default: _drop, ...rest } = binding;
  return defaultValue === undefined
    ? (rest as ValueBinding)
    : ({ ...rest, default: defaultValue } as ValueBinding);
}

function initialFormat(value: unknown): LiteralFormat {
  return value === undefined || typeof value === "string" ? "text" : "json";
}

function initialText(value: unknown): string {
  if (value === undefined) return "";
  return typeof value === "string" ? value : JSON.stringify(value);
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
  const [format, setFormat] = useState<LiteralFormat>(() => initialFormat(value));
  const [text, setText] = useState(() => initialText(value));
  const [shown, setShown] = useState(value);
  const [emitted, setEmitted] = useState(value);
  const [baseline, setBaseline] = useState(value);
  const [invalid, setInvalid] = useState(false);

  if (!Object.is(shown, value)) {
    setShown(value);
    if (!sameJsonValue(emitted, value)) {
      setEmitted(value);
      setBaseline(value);
      setFormat(initialFormat(value));
      setText(initialText(value));
      setInvalid(false);
    }
  }

  const emit = (next: unknown) => {
    setEmitted(next);
    onChange(next);
  };

  const switchFormat = (nextFormat: LiteralFormat) => {
    if (nextFormat === format) return;
    setFormat(nextFormat);
    if (nextFormat === "text") {
      setInvalid(false);
      const next = allowEmpty && text === "" ? undefined : text;
      setBaseline(next);
      emit(next);
      return;
    }
    if (allowEmpty && text.trim() === "") {
      setInvalid(false);
      setBaseline(undefined);
      emit(undefined);
      return;
    }
    const parsed = parseJsonStrict(text);
    if (parsed.ok) {
      setInvalid(false);
      setBaseline(parsed.value);
      emit(parsed.value);
    } else {
      setInvalid(true);
      emit(baseline);
    }
  };

  return (
    <>
      <ChoiceField
        label={t("binding.formatFor", { field: label })}
        value={format}
        options={LITERAL_FORMATS.map((each) => ({ value: each, label: t(`binding.format.${each}`) }))}
        onChange={switchFormat}
      />
      <Field label={label} error={invalid ? t("binding.json.invalid") : undefined}>
        <Textarea
          mono={format === "json"}
          rows={text.includes("\n") ? 3 : 2}
          value={text}
          onFocus={() => {
            if (!invalid) setBaseline(emitted);
          }}
          onBlur={() => {
            if (!invalid) setBaseline(emitted);
          }}
          onChange={(event) => {
            const raw = event.target.value;
            setText(raw);
            if (format === "text") {
              setInvalid(false);
              const next = allowEmpty && raw === "" ? undefined : raw;
              setBaseline(next);
              emit(next);
              return;
            }
            if (allowEmpty && raw.trim() === "") {
              setInvalid(false);
              emit(undefined);
              return;
            }
            const parsed = parseJsonStrict(raw);
            if (parsed.ok) {
              setInvalid(false);
              emit(parsed.value);
            } else {
              setInvalid(true);
              emit(baseline);
            }
          }}
        />
      </Field>
    </>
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
          multiline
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
  hint,
  value,
  optional = false,
  multiline = false,
  mono = false,
  allowBindings = true,
  emptyStepsHint,
  steps,
  onChange,
}: {
  label: string;
  hint?: string;
  value: string | ValueBinding | undefined;
  optional?: boolean;
  multiline?: boolean;
  mono?: boolean;
  allowBindings?: boolean;
  emptyStepsHint?: string;
  steps: readonly { id: string; title: string }[];
  onChange: (next: string | ValueBinding | undefined, addContextStep?: string, promote?: boolean) => void;
}) {
  const t = useMessages("processes");
  const mode = allowBindings ? bindingModeOf(value) : "literal";
  const binding = mode !== "literal" && isBindingCandidate(value) ? (value as ValueBinding) : null;
  const availableModes: readonly BindingMode[] = allowBindings ? BINDING_MODES : ["literal"];

  const switchMode = (nextMode: BindingMode) => {
    if (nextMode === mode) return;
    if (nextMode === "literal") {
      const fallback = typeof binding?.default === "string" ? binding.default : "";
      onChange(optional && fallback === "" ? undefined : fallback);
    } else if (nextMode === "fromInput") {
      onChange({ fromInput: "" }, undefined, true);
    } else {
      onChange({ fromStep: "", path: "" }, undefined, true);
    }
  };

  return (
    <div className="processes__field-row processes__form">
      <ChoiceField
        label={t("binding.modeFor", { field: label })}
        value={mode}
        options={availableModes.map((each) => ({ value: each, label: t(`binding.mode.${each}`) }))}
        onChange={switchMode}
      />
      {mode === "literal" ? (
        <TextField
          label={label}
          hint={hint}
          multiline={multiline}
          mono={mono}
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
            emptyStepsHint={emptyStepsHint}
            textDefault
            onChange={(next, stepId) => onChange(next, stepId, true)}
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
  legacySteps = [],
  onChange,
}: {
  spec: ProcessSpec;
  step: ProcessStep;
  value: Record<string, unknown> | undefined;
  readOnly?: boolean;
  legacySteps?: readonly string[];
  onChange: (
    nextInput: Record<string, unknown> | undefined,
    addContextStep?: string,
    promote?: boolean,
  ) => void;
}) {
  const t = useMessages("processes");
  const [newKey, setNewKey] = useState("");
  const entries = Object.entries(value ?? {});
  const allowBindings = legacySteps.length === 0;
  const availableModes: readonly BindingMode[] = allowBindings ? BINDING_MODES : ["literal"];
  const upstreamSteps = upstreamStepIds(spec, step.id).map((id) => ({
    id,
    title: spec.steps.find((each) => each.id === id)?.title || id,
  }));

  const setField = (key: string, nextValue: unknown, addContextStep?: string, promote = false) => {
    onChange({ ...(value ?? {}), [key]: nextValue }, addContextStep, promote);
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
      {!allowBindings && (
        <div className="processes__field-row">
          <Callout tone="warning" role="status">
            {t("binding.legacyV1Blocked", { steps: legacySteps.join(", ") })}
          </Callout>
        </div>
      )}
      {entries.length === 0 ? (
        <p className="processes__field-row processes__hint">{t("binding.input.empty")}</p>
      ) : (
        <ul className="processes__step-rows" aria-label={t("binding.input.list")}>
          {entries.map(([key, entryValue]) => {
            const mode = specUsesBindings(spec) ? bindingModeOf(entryValue) : "literal";
            const binding =
              mode !== "literal" && isBindingCandidate(entryValue) ? (entryValue as ValueBinding) : null;
            const switchMode = (nextMode: BindingMode) => {
              if (nextMode === mode) return;
              if (nextMode === "literal") setField(key, binding?.default ?? "");
              else if (nextMode === "fromInput") setField(key, { fromInput: key }, undefined, true);
              else setField(key, { fromStep: "", path: "" }, undefined, true);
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
                  options={availableModes.map((each) => ({ value: each, label: t(`binding.mode.${each}`) }))}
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
                      onChange={(next, stepId) => setField(key, next, stepId, true)}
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
