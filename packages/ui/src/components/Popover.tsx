import { Popover as PopoverPrimitive } from "radix-ui";
import type { ComponentPropsWithRef } from "react";
import { cx } from "../internal/cx.ts";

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
  sideOffset = 8,
  align = "start",
  collisionPadding = 8,
  ...props
}: PopoverContentProps) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        {...props}
        sideOffset={sideOffset}
        align={align}
        collisionPadding={collisionPadding}
        className={cx("vr-popover", "vr-popover--panel", className)}
      />
    </PopoverPrimitive.Portal>
  );
}
