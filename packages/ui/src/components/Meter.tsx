import type { ComponentPropsWithRef } from "react";
import { cx } from "../internal/cx.ts";

export type MeterProps = Omit<ComponentPropsWithRef<"span">, "children" | "role"> & {
  /** The amount used, between 0 and `max`; values outside are clamped. */
  value: number;
  /** The whole: 100 by default. */
  max?: number;
  /** Accessible name: what is being measured ("December budget"). */
  label: string;
  /** The value as it should be read aloud ("US$ 38 of US$ 120"). A percentage by default. */
  valueText?: string;
};

/**
 * A thin bar for how much of a known whole is used: a budget, a quota. Put the figure next to it
 * in words; the bar only shows the proportion. Not for progress over time (use a Spinner or a
 * status) and not for shares of several kinds (use CoverageBar).
 */
export function Meter({ value, max = 100, label, valueText, className, ...props }: MeterProps) {
  const whole = max > 0 ? max : 1;
  const now = Math.min(Math.max(value, 0), whole);
  const percent = Math.round((now / whole) * 100);
  return (
    // biome-ignore lint/a11y/useSemanticElements: a native <meter> paints differently in every engine and cannot take the tokens.
    <span
      {...props}
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={whole}
      aria-valuenow={now}
      aria-valuetext={valueText ?? `${percent}%`}
      className={cx("vr-meter", className)}
    >
      <span className="vr-meter__segment" style={{ width: `${percent}%` }} />
    </span>
  );
}
