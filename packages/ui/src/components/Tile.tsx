import type { LucideIcon } from "lucide-react";
import type { ComponentPropsWithRef, ReactNode } from "react";
import { cx } from "../internal/cx.ts";
import { Icon } from "./Icon.tsx";
import type { SectorTone } from "./SectorBadge.tsx";

export type TileSize = "md" | "sm";

export type TileProps = Omit<ComponentPropsWithRef<"span">, "children"> & {
  tone?: SectorTone;
  icon?: LucideIcon;
  size?: TileSize;
  children?: ReactNode;
  label?: string;
};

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
