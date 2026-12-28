import { createElement, type HTMLAttributes, type Ref } from "react";
import { cx } from "../internal/cx.ts";

export type SurfaceVariant = "card" | "panel" | "row";

export type SurfaceProps = HTMLAttributes<HTMLElement> & {
  ref?: Ref<HTMLElement>;
  variant?: SurfaceVariant;
  as?: "div" | "section" | "article" | "li" | "aside";
  interactive?: boolean;
  selected?: boolean;
};

export function Surface({
  variant = "card",
  as = "div",
  interactive = false,
  selected = false,
  className,
  ...props
}: SurfaceProps) {
  return createElement(as, {
    ...props,
    "data-interactive": interactive || undefined,
    "data-selected": selected || undefined,
    className: cx("vr-surface", `vr-surface--${variant}`, className),
  });
}
