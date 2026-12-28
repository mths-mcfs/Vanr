import type { ComponentPropsWithRef } from "react";
import { cx } from "../internal/cx.ts";

export type MeterProps = Omit<ComponentPropsWithRef<"span">, "children" | "role"> & {
  value: number;
  max?: number;
  label: string;
  valueText?: string;
};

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
