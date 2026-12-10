import * as UI from "@vanr/ui";
import { Check } from "lucide-react";
import type { ReactNode } from "react";
import { useMessages } from "../../i18n/react.tsx";

export type Choice = {
  value: string;
  label: string;
  leading?: ReactNode;
  disabled?: boolean;
};

/**
 * The options of one setting as the rows of a group, opened from the setting's row: the chosen one carries a check,
 * and picking one (or going back) returns to the setting.
 */
export function ChoiceList({
  label,
  note,
  choices,
  value,
  onPick,
  onBack,
}: {
  /** What is being chosen: the group's label. */
  label: string;
  /** One sentence under the group: what the choice changes. */
  note?: string;
  choices: readonly Choice[];
  value: string;
  onPick: (value: string) => void;
  onBack: () => void;
}) {
  const t = useMessages("desk");
  return (
    <>
      <UI.Group label={label}>
        {choices.map((c) => (
          <UI.Row
            key={c.value}
            kind="property"
            title={c.label}
            leading={c.leading}
            disabled={c.disabled}
            trailing={c.value === value ? <UI.Icon icon={Check} label={t("choice.current")} /> : null}
            onClick={() => onPick(c.value)}
          />
        ))}
        <UI.GroupActions>
          <UI.Button variant="quiet" size="sm" onClick={onBack}>
            {t("choice.back")}
          </UI.Button>
        </UI.GroupActions>
      </UI.Group>
      {note !== undefined && <p className="bridges-note">{note}</p>}
    </>
  );
}
