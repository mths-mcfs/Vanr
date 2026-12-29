import { useApiQuery } from "@vanr/client/react";
import type * as T from "@vanr/contract";
import * as UI from "@vanr/ui";
import { ChevronDown, ChevronUp } from "lucide-react";
import { useState } from "react";
import { useMessages } from "../../i18n/react.tsx";
import { ChoiceList } from "./ChoiceList.tsx";
import {
  DEBOUNCE_PRESETS,
  DEFAULT_DEBOUNCE_MS,
  DEFAULT_OPEN_MSGS_PER_MIN,
  DEFAULT_OPEN_NEW_CONTACTS_PER_DAY,
  type DeskOpenPolicyForm,
  MAX_DEBOUNCE_MS,
  MAX_OPEN_MSGS_PER_MIN,
  MAX_OPEN_NEW_CONTACTS_PER_DAY,
} from "./deskRuntime.ts";

const DEFAULT = "default";
const SECTOR_MODEL = "__sector__";

const isPreset = (ms: number) => (DEBOUNCE_PRESETS as readonly number[]).includes(ms);

export function RuntimeTuning({
  model,
  debounceMs,
  audienceMode,
  openPolicy,
  onModelChange,
  onDebounceChange,
  onOpenPolicyChange,
}: {
  model: string | null;
  debounceMs: number | null;
  audienceMode: T.DeskAudienceMode;
  openPolicy: DeskOpenPolicyForm;
  onModelChange: (model: string | null) => void;
  onDebounceChange: (ms: number | null) => void;
  onOpenPolicyChange: (policy: DeskOpenPolicyForm) => void;
}) {
  const t = useMessages("desk");
  const [picking, setPicking] = useState<"model" | "debounce" | null>(null);
  const [advanced, setAdvanced] = useState(
    () =>
      (debounceMs !== null && !isPreset(debounceMs)) ||
      openPolicy.maxMessagesPerContactPerMin !== null ||
      openPolicy.maxNewContactsPerDay !== null,
  );
  const [raw, setRaw] = useState(() => String(debounceMs ?? DEFAULT_DEBOUNCE_MS));
  const [rawPerMin, setRawPerMin] = useState(() =>
    openPolicy.maxMessagesPerContactPerMin === null ? "" : String(openPolicy.maxMessagesPerContactPerMin),
  );
  const [rawDaily, setRawDaily] = useState(() =>
    openPolicy.maxNewContactsPerDay === null ? "" : String(openPolicy.maxNewContactsPerDay),
  );
  const models = useApiQuery("listModels", {}).data?.models ?? [];
  const runnable = models.filter((each) => each.available);
  const seconds = (ms: number) => t("deskRuntime.debounce.seconds", { n: ms / 1000 });
  const presetLabel = (ms: number) => (ms === 0 ? t("deskRuntime.debounce.none") : seconds(ms));
  const outOfRange =
    debounceMs !== null && (!Number.isInteger(debounceMs) || debounceMs < 0 || debounceMs > MAX_DEBOUNCE_MS);
  const perMinInvalid =
    openPolicy.maxMessagesPerContactPerMin !== null &&
    (!Number.isInteger(openPolicy.maxMessagesPerContactPerMin) ||
      openPolicy.maxMessagesPerContactPerMin < 1 ||
      openPolicy.maxMessagesPerContactPerMin > MAX_OPEN_MSGS_PER_MIN);
  const dailyInvalid =
    openPolicy.maxNewContactsPerDay !== null &&
    (!Number.isInteger(openPolicy.maxNewContactsPerDay) ||
      openPolicy.maxNewContactsPerDay < 1 ||
      openPolicy.maxNewContactsPerDay > MAX_OPEN_NEW_CONTACTS_PER_DAY);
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
      <UI.SwitchRow
        title={t("deskRuntime.openPolicy.pauseOnHuman")}
        detail={t("deskRuntime.openPolicy.pauseOnHumanHint")}
        checked={openPolicy.pauseOnHumanReply}
        onCheckedChange={(checked) => onOpenPolicyChange({ ...openPolicy, pauseOnHumanReply: checked })}
      />
      <UI.Row
        kind="property"
        title={t("deskRuntime.advanced")}
        trailing={<UI.Icon icon={advanced ? ChevronUp : ChevronDown} />}
        onClick={() => setAdvanced((open) => !open)}
      />
      {advanced && (
        <>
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
          {audienceMode === "open" && (
            <>
              <div className="bridges-field">
                <UI.Field
                  label={t("deskRuntime.openPolicy.perMinLabel")}
                  hint={t("deskRuntime.openPolicy.perMinHint", {
                    default: DEFAULT_OPEN_MSGS_PER_MIN,
                    max: MAX_OPEN_MSGS_PER_MIN,
                  })}
                  error={perMinInvalid ? t("deskRuntime.openPolicy.perMinOutOfRange") : undefined}
                >
                  <UI.Input
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={MAX_OPEN_MSGS_PER_MIN}
                    placeholder={String(DEFAULT_OPEN_MSGS_PER_MIN)}
                    value={rawPerMin}
                    onChange={(e) => {
                      const next = e.target.value;
                      setRawPerMin(next);
                      onOpenPolicyChange({
                        ...openPolicy,
                        maxMessagesPerContactPerMin: next.trim() === "" ? null : Number(next),
                      });
                    }}
                  />
                </UI.Field>
              </div>
              <div className="bridges-field">
                <UI.Field
                  label={t("deskRuntime.openPolicy.dailyCapLabel")}
                  hint={t("deskRuntime.openPolicy.dailyCapHint", {
                    default: DEFAULT_OPEN_NEW_CONTACTS_PER_DAY,
                    max: MAX_OPEN_NEW_CONTACTS_PER_DAY,
                  })}
                  error={dailyInvalid ? t("deskRuntime.openPolicy.dailyCapOutOfRange") : undefined}
                >
                  <UI.Input
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={MAX_OPEN_NEW_CONTACTS_PER_DAY}
                    placeholder={String(DEFAULT_OPEN_NEW_CONTACTS_PER_DAY)}
                    value={rawDaily}
                    onChange={(e) => {
                      const next = e.target.value;
                      setRawDaily(next);
                      onOpenPolicyChange({
                        ...openPolicy,
                        maxNewContactsPerDay: next.trim() === "" ? null : Number(next),
                      });
                    }}
                  />
                </UI.Field>
              </div>
            </>
          )}
        </>
      )}
    </UI.Group>
  );
}
