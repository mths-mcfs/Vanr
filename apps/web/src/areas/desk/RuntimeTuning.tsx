import { useApiQuery } from "@vanr/client/react";
import * as UI from "@vanr/ui";
import { useState } from "react";
import { useMessages } from "../../i18n/react.tsx";
import {
  ALWAYS_ON_TOOL,
  DEBOUNCE_PRESETS,
  DEFAULT_DEBOUNCE_MS,
  DESK_TOOLS,
  type DeskTool,
  MAX_DEBOUNCE_MS,
} from "./deskRuntime.ts";

const DEFAULT = "default";
/** The model choice that leaves replies to the sector's profile. */
const SECTOR_MODEL = "__sector__";
const CUSTOM = "custom";

/** What a tool needs granted before the runtime offers it, as a message key. */
const NEEDS: Partial<Record<DeskTool, "bases" | "calendars" | "intake">> = {
  catalog_search: "bases",
  calendar_check: "calendars",
  trigger_sector_process: "intake",
};

export function RuntimeTuning({
  model,
  debounceMs,
  tools,
  has,
  onModelChange,
  onDebounceChange,
  onToolsChange,
}: {
  /** The bridge's own reply model; null: the sector's. */
  model: string | null;
  debounceMs: number | null;
  tools: DeskTool[];
  /**
   * What is granted, so a tool switched on without it can say so. `intake`: an active intake process; one that
   * isn't active (or couldn't be checked) is `intakeInactive`.
   */
  has: { bases: boolean; calendars: boolean; intake: boolean; intakeInactive: boolean };
  onModelChange: (model: string | null) => void;
  onDebounceChange: (ms: number | null) => void;
  onToolsChange: (next: DeskTool[]) => void;
}) {
  const t = useMessages("desk");
  const preset = (ms: number | null) =>
    ms === null ? DEFAULT : (DEBOUNCE_PRESETS as readonly number[]).includes(ms) ? String(ms) : CUSTOM;
  const [choice, setChoice] = useState(() => preset(debounceMs));
  // The custom field keeps what was typed: an empty field is out of range, not zero.
  const [raw, setRaw] = useState(() => String(debounceMs ?? DEFAULT_DEBOUNCE_MS));
  const seconds = (ms: number) => t("deskRuntime.debounce.seconds", { n: ms / 1000 });
  const outOfRange =
    debounceMs !== null && (!Number.isInteger(debounceMs) || debounceMs < 0 || debounceMs > MAX_DEBOUNCE_MS);

  return (
    <section className="desk-grid" aria-label={t("deskRuntime.tuning.section")}>
      <h3 className="desk-strong desk-section-title">{t("deskRuntime.tuning.section")}</h3>
      <ReplyModel model={model} onChange={onModelChange} />
      <UI.Field label={t("deskRuntime.debounce.label")} hint={t("deskRuntime.debounce.hint")}>
        <UI.Select
          value={choice}
          onValueChange={(v) => {
            setChoice(v);
            if (v === DEFAULT) onDebounceChange(null);
            else if (v !== CUSTOM) onDebounceChange(Number(v));
            else {
              const ms = debounceMs ?? DEFAULT_DEBOUNCE_MS;
              setRaw(String(ms));
              onDebounceChange(ms);
            }
          }}
        >
          <UI.SelectItem value={DEFAULT}>
            {t("deskRuntime.debounce.default", { value: seconds(DEFAULT_DEBOUNCE_MS) })}
          </UI.SelectItem>
          {DEBOUNCE_PRESETS.map((ms) => (
            <UI.SelectItem key={ms} value={String(ms)}>
              {ms === 0 ? t("deskRuntime.debounce.none") : seconds(ms)}
            </UI.SelectItem>
          ))}
          <UI.SelectItem value={CUSTOM}>{t("deskRuntime.debounce.custom")}</UI.SelectItem>
        </UI.Select>
      </UI.Field>
      {choice === CUSTOM && (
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
      )}

      <fieldset className="desk-fieldset desk-grid">
        <legend className="desk-strong desk-sm">{t("deskRuntime.tools.label")}</legend>
        <p className="desk-sm desk-muted">{t("deskRuntime.tools.lead")}</p>
        {DESK_TOOLS.map((tool) => {
          const always = tool === ALWAYS_ON_TOOL;
          const on = always || tools.includes(tool);
          const need = NEEDS[tool];
          const missing = on && need !== undefined && !has[need];
          const needKey = need === "intake" && has.intakeInactive ? "intakeInactive" : need;
          return (
            <div key={tool} className="desk-grid">
              <UI.Switch
                label={t(`deskRuntime.tool.${tool}`)}
                hint={t(always ? "deskRuntime.tools.alwaysOn" : `deskRuntime.toolHint.${tool}`)}
                checked={on}
                disabled={always}
                onCheckedChange={(v) => onToolsChange(v ? [...tools, tool] : tools.filter((x) => x !== tool))}
              />
              {missing && needKey && (
                <p className="desk-tone desk-sm" data-tone="warn">
                  {t(`deskRuntime.toolNeeds.${needKey}`)}
                </p>
              )}
            </div>
          );
        })}
      </fieldset>
    </section>
  );
}

/** The models the workspace can run, and the saved one even when it no longer offers it. */
function ReplyModel({ model, onChange }: { model: string | null; onChange: (model: string | null) => void }) {
  const t = useMessages("desk");
  const models = useApiQuery("listModels", {}).data?.models ?? [];
  const runnable = models.filter((each) => each.available);
  return (
    <UI.Field label={t("deskRuntime.model.label")} hint={t("deskRuntime.model.hint")}>
      <UI.Select value={model ?? SECTOR_MODEL} onValueChange={(v) => onChange(v === SECTOR_MODEL ? null : v)}>
        <UI.SelectItem value={SECTOR_MODEL}>{t("deskRuntime.model.sector")}</UI.SelectItem>
        {model !== null && !runnable.some((each) => each.id === model) && (
          <UI.SelectItem value={model}>
            {models.find((each) => each.id === model)?.label ?? model}
          </UI.SelectItem>
        )}
        {runnable.map((each) => (
          <UI.SelectItem key={each.id} value={each.id}>
            {each.label}
          </UI.SelectItem>
        ))}
      </UI.Select>
    </UI.Field>
  );
}
