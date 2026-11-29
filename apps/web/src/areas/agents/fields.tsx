// The parts of an agent that both the creation and the profile's settings edit: its look and who may
// talk to it.
import type { AgentAppearance, AgentAudience, Member } from "@vanr/contract";
import {
  AgentSigil,
  Button,
  Checkbox,
  LOOK_PARTS,
  type LookPart,
  normalizeLook,
  Radio,
  RadioGroup,
  randomLook,
} from "@vanr/ui";
import { Shuffle } from "lucide-react";
import { useLookup, useMessages } from "../../i18n/react.tsx";

const PARTS = Object.keys(LOOK_PARTS) as LookPart[];

/**
 * The look: a preview, "Shuffle", and one row per part whose every option shows this agent with that
 * option on. A stored part outside the lists reads as the first option of its row.
 */
export function AppearanceFields({
  value,
  onChange,
  disabled = false,
}: {
  value: AgentAppearance;
  onChange: (next: AgentAppearance) => void;
  disabled?: boolean;
}) {
  const t = useMessages("agents");
  const lookup = useLookup("agents");
  const look = normalizeLook(value);
  // Shades and a mustache sit over the eyes and the mouth: those rows draw without them, so their options
  // stay apart.
  const bare = { ...look, adornment: "none", extra: "none" } as const;
  return (
    <fieldset className="agent-fieldset">
      <legend className="page__heading">{t("appearance.title")}</legend>
      <div className="agent-look">
        <div className="agent-look__preview">
          <AgentSigil agentId="preview" appearance={look} name={t("appearance.preview")} size="xl" />
          <Button
            variant="secondary"
            icon={<Shuffle size={16} />}
            disabled={disabled}
            onClick={() => onChange(randomLook())}
          >
            {t("appearance.random")}
          </Button>
        </div>
        <div className="agent-look__parts">
          {PARTS.map((part) => (
            <fieldset key={part} className="agent-look__part">
              <legend className="agent-look__label">{t(`appearance.${part}`)}</legend>
              <div className="agent-look__options">
                {LOOK_PARTS[part].map((option) => {
                  const name = lookup(`appearance.${part}.${option}`) ?? option;
                  return (
                    <button
                      key={option}
                      type="button"
                      className="agent-look__option"
                      aria-label={name}
                      title={name}
                      aria-pressed={look[part] === option}
                      disabled={disabled}
                      onClick={() => onChange({ ...look, [part]: option })}
                    >
                      <AgentSigil
                        agentId={option}
                        appearance={{
                          ...(part === "eyes" || part === "mouth" ? bare : look),
                          [part]: option,
                        }}
                        name=""
                        aria-hidden="true"
                        size="lg"
                      />
                    </button>
                  );
                })}
              </div>
            </fieldset>
          ))}
        </div>
      </div>
    </fieldset>
  );
}

export function AudienceFields({
  value,
  onChange,
  people,
  disabled = false,
}: {
  value: AgentAudience;
  onChange: (next: AgentAudience) => void;
  people: readonly Member[];
  disabled?: boolean;
}) {
  const t = useMessages("agents");
  const missing = value.mode === "people" && value.userIds.length === 0;
  return (
    <fieldset className="agent-fieldset">
      <legend className="page__heading">{t("audience.title")}</legend>
      <RadioGroup
        value={value.mode}
        disabled={disabled}
        aria-label={t("audience.title")}
        onValueChange={(mode) =>
          onChange({
            mode: mode === "people" || mode === "owner" ? mode : "everyone",
            userIds: value.userIds,
          })
        }
      >
        <Radio value="everyone" label={t("audience.everyone")} />
        <Radio value="owner" label={t("audience.owner")} />
        <Radio value="people" label={t("audience.people")} />
      </RadioGroup>
      {value.mode === "people" && (
        <ul className="agent-picks" aria-label={t("audience.people")}>
          {people.map((person) => (
            <li key={person.userId}>
              <Checkbox
                label={person.name}
                disabled={disabled}
                checked={value.userIds.includes(person.userId)}
                onCheckedChange={(on) =>
                  onChange({
                    mode: "people",
                    userIds:
                      on === true
                        ? [...value.userIds, person.userId]
                        : value.userIds.filter((id) => id !== person.userId),
                  })
                }
              />
            </li>
          ))}
        </ul>
      )}
      {missing && (
        <p className="agent-error" role="alert">
          {t("audience.pickOne")}
        </p>
      )}
    </fieldset>
  );
}
