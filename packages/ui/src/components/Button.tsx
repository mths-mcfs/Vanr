import type { ComponentPropsWithRef, MouseEvent, ReactNode } from "react";
import { cx } from "../internal/cx.ts";
import { GlassLayer, type GlassOptics } from "../liquid-glass/index.ts";
import { Spinner } from "./Spinner.tsx";

/**
 * primary: the one dark action of a group or a screen. quiet: the other actions beside it, a soft
 * fill with no edge. secondary: an outlined action standing alone, away from a group. ghost: a
 * toolbar or icon action. danger: a destructive confirmation.
 */
export type ButtonVariant = "primary" | "quiet" | "secondary" | "ghost" | "danger";
export type ButtonSize = "sm" | "md" | "lg";

const SECONDARY_GLASS_OPTICS: GlassOptics = {
  tintColor: "var(--vr-bg-raised)",
  borderColor: "var(--vr-line-control)",
  borderAlpha: 0.72,
  borderWidth: 1,
  clearBlur: 1.4,
  clearBlurEdge: 2.6,
  saturation: 1.25,
  dark: {
    tint: 0.72,
    tintColor: "var(--vr-bg-raised)",
    borderColor: "var(--vr-line-control)",
    borderAlpha: 0.78,
  },
};

const QUIET_GLASS_OPTICS: GlassOptics = {
  tintColor: "var(--vr-bg-sunken)",
  borderColor: "var(--vr-line)",
  borderAlpha: 0.45,
  borderWidth: 0.8,
  clearBlur: 1.2,
  clearBlurEdge: 2.4,
  saturation: 1.2,
  shadow: 0.45,
  dark: {
    tint: 0.62,
    tintColor: "var(--vr-bg-sunken)",
    borderColor: "var(--vr-line)",
    borderAlpha: 0.55,
  },
};

type BaseProps = Omit<ComponentPropsWithRef<"button">, "children"> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Shows a spinner, keeps the width and blocks clicks while staying focusable. */
  loading?: boolean;
};

type LabelledButton = BaseProps & {
  children: ReactNode;
  /** Leading icon, usually an <Icon />. */
  icon?: ReactNode;
};

type IconOnlyButton = BaseProps & {
  children?: undefined;
  icon: ReactNode;
  /** An icon-only button has no visible text, so it needs an accessible name. */
  "aria-label": string;
};

export type ButtonProps = LabelledButton | IconOnlyButton;

export function Button({
  variant = "secondary",
  size = "md",
  loading = false,
  icon,
  children,
  className,
  type = "button",
  onClick,
  ...props
}: ButtonProps) {
  const iconOnly = children === undefined;
  const usesGlass = variant !== "ghost";
  const interactive = !props.disabled && !loading;
  const isTinted = variant === "primary" || variant === "danger";

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (loading) {
      event.preventDefault();
      return;
    }
    onClick?.(event);
  };
  return (
    <button
      {...props}
      type={type}
      onClick={handleClick}
      aria-busy={loading || undefined}
      aria-disabled={loading || props["aria-disabled"] || undefined}
      data-loading={loading || undefined}
      data-glass-host={usesGlass ? "" : undefined}
      className={cx(
        "vr-button",
        `vr-button--${variant}`,
        `vr-button--${size}`,
        iconOnly && "vr-button--icon",
        className,
      )}
    >
      {usesGlass && (
        <GlassLayer
          material={isTinted ? "tinted" : "clear"}
          tint={isTinted ? undefined : variant === "secondary" ? 0.76 : 0.66}
          optics={
            isTinted ? undefined : variant === "secondary" ? SECONDARY_GLASS_OPTICS : QUIET_GLASS_OPTICS
          }
          disabled={Boolean(props.disabled)}
          swell={interactive}
          pull={interactive}
        />
      )}
      <span className="vr-button__content">
        {icon !== undefined && <span className="vr-button__icon">{icon}</span>}
        {!iconOnly && <span className="vr-button__label">{children}</span>}
      </span>
      {loading && <Spinner className="vr-button__spinner" size={size === "lg" ? "md" : "sm"} />}
    </button>
  );
}
