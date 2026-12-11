import { Popover as PopoverPrimitive } from "radix-ui";
import type { ComponentPropsWithRef } from "react";
import { cx } from "../internal/cx.ts";
import { GlassLayer, type GlassOptics } from "../liquid-glass/index.ts";

const OVERLAY_GLASS_OPTICS: GlassOptics = {
  bendMode: "radial",
  tintColor: "var(--vr-bg-overlay)",
  borderColor: "var(--vr-line)",
  borderAlpha: 0.72,
  borderWidth: 1,
  frostMix: 0.89,
  frostEdge: 1.15,
  saturation: 1.4,
  refraction: 1,
  bendDepth: 0.7,
  bendCurve: 12,
  dispersion: 0.06,
  magnify: 0,
  light: 0.65,
  cursorLight: false,
  shadow: 1,
  dark: {
    tint: 0.84,
    tintColor: "var(--vr-bg-overlay)",
    borderColor: "#ffffff",
    borderAlpha: 0.22,
  },
};

export const Popover = PopoverPrimitive.Root;
export const PopoverTrigger = PopoverPrimitive.Trigger;
export const PopoverClose = PopoverPrimitive.Close;

export type PopoverContentProps = ComponentPropsWithRef<typeof PopoverPrimitive.Content> & {
  /** Names the panel for assistive tech. */
  "aria-label": string;
};

/** A panel of controls beside the button that opens it. A list of actions is a <Menu /> instead. */
export function PopoverContent({
  className,
  children,
  sideOffset = 8,
  align = "start",
  collisionPadding = 8,
  ...props
}: PopoverContentProps) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        {...props}
        data-glass-host=""
        sideOffset={sideOffset}
        align={align}
        collisionPadding={collisionPadding}
        className={cx("vr-popover", "vr-popover--panel", className)}
      >
        <GlassLayer
          material="clear"
          blur={10.25}
          tint={0.82}
          restHeight={64}
          swell={false}
          pull={false}
          optics={OVERLAY_GLASS_OPTICS}
        />
        <div className="vr-popover__scroll">{children}</div>
      </PopoverPrimitive.Content>
    </PopoverPrimitive.Portal>
  );
}
