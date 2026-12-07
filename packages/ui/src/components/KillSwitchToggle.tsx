import { Switch as SwitchPrimitive } from "radix-ui";
import { type ComponentPropsWithRef, type ReactNode, useId } from "react";
import { cx } from "../internal/cx.ts";

export type KillSwitchToggleProps = Omit<
  ComponentPropsWithRef<typeof SwitchPrimitive.Root>,
  "asChild" | "children" | "checked" | "defaultChecked" | "onCheckedChange"
> & {
  /** Visible label: what the switch stops, such as the sector's name. */
  label: ReactNode;
  paused: boolean;
  onPausedChange?: (paused: boolean) => void;
  /** The visible state words, in the interface language. */
  stateLabels: { running: string; paused: string };
};

/**
 * Pauses or resumes everything a sector runs. The switch is on while the sector runs; the state
 * word beside it says which, so the state never rests on color alone.
 */
export function KillSwitchToggle({
  label,
  paused,
  onPausedChange,
  stateLabels,
  id,
  className,
  ...props
}: KillSwitchToggleProps) {
  const generated = useId();
  const controlId = id ?? `${generated}-control`;
  const labelId = `${generated}-label`;
  const state = paused ? "paused" : "running";
  return (
    <span className={cx("vr-killswitch-field", className)} data-disabled={props.disabled || undefined}>
      <SwitchPrimitive.Root
        {...props}
        asChild={false}
        id={controlId}
        aria-labelledby={labelId}
        checked={!paused}
        onCheckedChange={(running) => onPausedChange?.(!running)}
        className="vr-killswitch"
      >
        <SwitchPrimitive.Thumb className="vr-killswitch__thumb" />
      </SwitchPrimitive.Root>
      <span className="vr-killswitch-field__text">
        <label className="vr-killswitch-field__label" id={labelId} htmlFor={controlId}>
          {label}
        </label>
        <span className="vr-killswitch-field__state" data-state={state}>
          {stateLabels[state]}
        </span>
      </span>
    </span>
  );
}
