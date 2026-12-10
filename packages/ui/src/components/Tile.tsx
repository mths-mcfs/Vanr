import type { LucideIcon } from "lucide-react";
import type { ComponentPropsWithRef, ReactNode } from "react";
import { cx } from "../internal/cx.ts";
import { Icon } from "./Icon.tsx";
import type { SectorTone } from "./SectorBadge.tsx";

/** md: 44px, radius 12, the tile of an IdentityRow. sm: 36px, radius 10, a Row's leading tile. */
export type TileSize = "md" | "sm";

export type TileProps = Omit<ComponentPropsWithRef<"span">, "children"> & {
  /** The sector tone the tile is filled with, under a white icon. Leave it out when the content
   *  paints itself, as the Principal Agent's face does. */
  tone?: SectorTone;
  /** The glyph on the tone. */
  icon?: LucideIcon;
  size?: TileSize;
  /** Content instead of an icon: <AgentSigil /> for the Principal Agent's face, which fills the tile. */
  children?: ReactNode;
  /** Accessible name. Without it the tile is decorative: the name beside it already says what it is. */
  label?: string;
};

/**
 * A rounded square that says what a thing is at a glance: a sector's tone and icon, or the agent's
 * face. It opens an IdentityRow and may lead a Row. Not a button, and not for people (use Avatar)
 * or for status (the tone is identity, never state).
 */
export function Tile({ tone, icon, size = "md", label, children, className, ...props }: TileProps) {
  const a11y =
    label === undefined ? { "aria-hidden": true as const } : { role: "img" as const, "aria-label": label };
  return (
    <span {...props} {...a11y} data-tone={tone} className={cx("vr-tile", `vr-tile--${size}`, className)}>
      {icon !== undefined && <Icon icon={icon} className="vr-tile__icon" />}
      {children}
    </span>
  );
}
