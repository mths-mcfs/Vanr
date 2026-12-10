import { useApiQuery } from "@vanr/client/react";
import * as UI from "@vanr/ui";
import { ChevronDown, ChevronUp } from "lucide-react";
import { useState } from "react";
import { useMessages } from "../../i18n/react.tsx";
import { ChoiceList } from "./ChoiceList.tsx";
import { DEBOUNCE_PRESETS, DEFAULT_DEBOUNCE_MS, MAX_DEBOUNCE_MS } from "./deskRuntime.ts";

const DEFAULT = "default";
/** The model choice that leaves replies to the sector's profile. */
const SECTOR_MODEL = "__sector__";

const isPreset = (ms: number) => (DEBOUNCE_PRESETS as readonly number[]).includes(ms);

/**
 * The bridge's limits as key-value rows: which model writes the replies and how long it waits for a customer to
 * finish typing. The exact wait in milliseconds, a number nobody should need, sits behind "Advanced".
 */
export function RuntimeTuning({
  model,
  debounceMs,
  onModelChange,
  onDebounceChange,
}: {
  /** The bridge's own reply model; null: the sector's. */
  model: string | null;
  debounceMs: number | null;
  onModelChange: (model: string | null) => void;
  onDebounceChange: (ms: number | null) => void;
}) {
  const t = useMessages("desk");
  const [picking, setPicking] = useState<"model" | "debounce" | null>(null);
  const [advanced, setAdvanced] = useState(() => debounceMs !== null && !isPreset(debounceMs));
  // The exact field keeps what was typed: an empty field is out of range, not zero.
  const [raw, setRaw] = useState(() => String(debounceMs ?? DEFAULT_DEBOUNCE_MS));
  const models = useApiQuery("listModels", {}).data?.models ?? [];
  const runnable = models.filter((each) => each.available);
  const seconds = (ms: number) => t("deskRuntime.debounce.seconds", { n: ms / 1000 });
  const presetLabel = (ms: number) => (ms === 0 ? t("deskRuntime.debounce.none") : seconds(ms));
  const outOfRange =
    debounceMs !== null && (!Number.isInteger(debounceMs) || debounceMs < 0 || debounceMs > MAX_DEBOUNCE_MS);
  const modelLabel =
    model === null
      ? t("deskRuntime.model.sector")
      : (models.find((each) => each.id === model)?.label ?? model);
  const waitLabel =
    debounceMs === null
      ? t("deskRuntime.debounce.default", { value: seconds(DEFAULT_DEBOUNCE_MS) })
      : outOfRange
        ? t("deskRuntime.debounce.invalid")
        : isPreset(debounceMs)
          ? presetLabel(debounceMs)
          : t("deskRuntime.debounce.ms", { n: debounceMs });

  if (picking === "model")
    return (
      <ChoiceList
        label={t("deskRuntime.model.label")}
        note={t("deskRuntime.model.hint")}
        value={model ?? SECTOR_MODEL}
        choices={[
          { value: SECTOR_MODEL, label: t("deskRuntime.model.sector") },
          // The saved model stays listed even when the workspace no longer offers it.
          ...(model !== null && !runnable.some((each) => each.id === model)
            ? [{ value: model, label: modelLabel }]
            : []),
          ...runnable.map((each) => ({ value: each.id, label: each.label })),
        ]}
        onPick={(v) => {
          onModelChange(v === SECTOR_MODEL ? null : v);
          setPicking(null);
        }}
        onBack={() => setPicking(null)}
      />
    );

  if (picking === "debounce")
    return (
      <ChoiceList
        label={t("deskRuntime.debounce.label")}
        note={t("deskRuntime.debounce.hint")}
        value={debounceMs === null ? DEFAULT : String(debounceMs)}
        choices={[
          {
            value: DEFAULT,
            label: t("deskRuntime.debounce.default", { value: seconds(DEFAULT_DEBOUNCE_MS) }),
          },
          ...DEBOUNCE_PRESETS.map((ms) => ({ value: String(ms), label: presetLabel(ms) })),
        ]}
        onPick={(v) => {
          const ms = v === DEFAULT ? null : Number(v);
          onDebounceChange(ms);
          setRaw(String(ms ?? DEFAULT_DEBOUNCE_MS));
          setPicking(null);
        }}
        onBack={() => setPicking(null)}
      />
    );

  return (
    <UI.Group>
      <UI.Row
        kind="property"
        title={t("deskRuntime.model.label")}
        value={modelLabel}
        trailing="chevron"
        onClick={() => setPicking("model")}
      />
      <UI.Row
        kind="property"
        title={t("deskRuntime.debounce.label")}
        value={waitLabel}
        trailing="chevron"
        onClick={() => setPicking("debounce")}
      />
      <UI.Row
        kind="property"
        title={t("deskRuntime.advanced")}
        trailing={<UI.Icon icon={advanced ? ChevronUp : ChevronDown} />}
        onClick={() => setAdvanced((open) => !open)}
      />
      {advanced && (
        <div className="bridges-field">
          <UI.Field
            label={t("deskRuntime.debounce.customLabel")}
            hint={t("deskRuntime.debounce.customHint", { max: MAX_DEBOUNCE_MS })}
            error={outOfRange ? t("deskRuntime.debounce.outOfRange") : undefined}
          >
            <UI.Input
              type="number"
              inputMode="numeric"
              min={0}
              max={MAX_DEBOUNCE_MS}
              step={100}
              value={raw}
              onChange={(e) => {
                setRaw(e.target.value);
                onDebounceChange(e.target.value.trim() === "" ? Number.NaN : Number(e.target.value));
              }}
            />
          </UI.Field>
        </div>
      )}
    </UI.Group>
  );
}
