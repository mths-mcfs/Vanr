import { CirclePause } from "lucide-react";
import type { ComponentPropsWithRef } from "react";
import { cx } from "../internal/cx.ts";
import { Icon } from "./Icon.tsx";

/** The agent tones a sector can wear: each is a wash and an ink in tokens.css. */
export const SECTOR_TONES = ["teal", "cobalt", "amber", "rose", "violet", "moss", "clay", "ink"] as const;

export type SectorTone = (typeof SECTOR_TONES)[number];

export type SectorBadgeProps = Omit<ComponentPropsWithRef<"span">, "children"> & {
  name: string;
  tone: SectorTone;
  /** Set while the sector's kill switch holds it: the visible word, in the interface language. */
  pausedLabel?: string;
};

export function SectorBadge({ name, tone, pausedLabel, className, ...props }: SectorBadgeProps) {
  const paused = pausedLabel !== undefined;
  return (
    <span
      {...props}
      data-tone={tone}
      data-paused={paused || undefined}
      className={cx("vr-sector", className)}
    >
      {paused ? (
        <Icon icon={CirclePause} size="sm" className="vr-sector__icon" />
      ) : (
        <span className="vr-sector__dot" aria-hidden="true" />
      )}
      <span className="vr-sector__name">{name}</span>
      {paused && <span className="vr-sector__state">{pausedLabel}</span>}
    </span>
  );
}
