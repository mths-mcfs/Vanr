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

export function ChoiceList({
  label,
  note,
  choices,
  value,
  onPick,
  onBack,
}: {
  label: string;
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
