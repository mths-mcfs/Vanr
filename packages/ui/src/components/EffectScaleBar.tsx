import type { EffectClass } from "@vanr/contract";
import type { ComponentPropsWithRef } from "react";
import { cx } from "../internal/cx.ts";

const SCALE: readonly EffectClass[] = ["K0", "K1", "K2", "K3"];

export type EffectScaleBarProps = Omit<ComponentPropsWithRef<"div">, "children"> & {
  effect: EffectClass;
  /** What this class means, in the interface language: "Cannot be undone". */
  description: string;
  /** Accessible name of the scale: "Effect". */
  label: string;
};

/** Where an action sits from K0 (only reads) to K3 (cannot be undone): steps, class and meaning. */
export function EffectScaleBar({ effect, description, label, className, ...props }: EffectScaleBarProps) {
  const level = SCALE.indexOf(effect);
  return (
    // biome-ignore lint/a11y/useSemanticElements: a native meter draws one bar, not the four labelled steps.
    <div
      {...props}
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={SCALE.length - 1}
      aria-valuenow={level}
      aria-valuetext={`${effect} · ${description}`}
      data-effect={effect}
      className={cx("vr-effect", className)}
    >
      <span className="vr-effect__steps" aria-hidden="true">
        {SCALE.map((step, index) => (
          <span key={step} className="vr-effect__step" data-on={index <= level || undefined} />
        ))}
      </span>
      <span className="vr-effect__code">{effect}</span>
      <span className="vr-effect__text">{description}</span>
    </div>
  );
}
