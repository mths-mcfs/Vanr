// "Personalize": how the interface looks, changed while it is on screen. Every choice applies at once
// and is kept in the browser (see src/app/theme.tsx).
import { Button, Icon, Popover, PopoverClose, PopoverContent, PopoverTrigger, Switch } from "@vanr/ui";
import { SlidersHorizontal, X } from "lucide-react";
import { useId } from "react";
import { APPEARANCE, choiceOf, useAppearance } from "../app/theme.tsx";
import { useMessages } from "../i18n/react.tsx";

/** From the quietest to the loudest, where the default is in the middle. */
const ORDER = { ...APPEARANCE, depth: ["flat", "subtle", "rich"] as const };

/** One choice among a few, side by side. */
function Choice({ name }: { name: "theme" | "accent" | "depth" | "grain" | "faces" | "shape" }) {
  const t = useMessages("shell");
  const { appearance, change } = useAppearance();
  const group = useId();
  return (
    <fieldset className="look__choice">
      <legend>{t(`look.${name}`)}</legend>
      <div className={name === "accent" ? "look__swatches" : "look__options"}>
        {ORDER[name].map((value) => (
          <label key={value} data-accent={name === "accent" ? value : undefined}>
            <input
              type="radio"
              className="vr-visually-hidden"
              name={group}
              value={value}
              checked={appearance[name] === value}
              onChange={() => {
                const next = choiceOf(name, value);
                if (next !== undefined) change(name, next);
              }}
            />
            <span className={name === "accent" ? "vr-visually-hidden" : undefined}>
              {t(`look.${name}.${value}` as "look.theme.system")}
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

export function PersonalizarPopover() {
  const t = useMessages("shell");
  const common = useMessages("common");
  const { appearance, change } = useAppearance();
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" className="rail__place" title={t("look.title")} aria-label={t("look.title")}>
          <Icon icon={SlidersHorizontal} />
        </button>
      </PopoverTrigger>
      <PopoverContent aria-label={t("look.title")} side="right" align="end">
        <div className="look">
          <header className="look__head">
            <h2>{t("look.title")}</h2>
            <PopoverClose asChild>
              <Button
                variant="ghost"
                size="sm"
                icon={<Icon icon={X} />}
                aria-label={common("action.close")}
              />
            </PopoverClose>
          </header>
          <Choice name="theme" />
          <Choice name="accent" />
          <Choice name="depth" />
          <Choice name="grain" />
          <Choice name="faces" />
          <Choice name="shape" />
          <Switch
            className="look__switch"
            label={t("look.followCursor")}
            checked={appearance.followCursor === "on"}
            onCheckedChange={(on) => change("followCursor", on ? "on" : "off")}
          />
          <Switch
            className="look__switch"
            label={t("look.motion")}
            checked={appearance.motion === "on"}
            onCheckedChange={(on) => change("motion", on ? "on" : "off")}
          />
        </div>
      </PopoverContent>
    </Popover>
  );
}
