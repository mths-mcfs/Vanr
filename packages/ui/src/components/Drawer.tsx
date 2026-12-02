import { Dialog as DialogPrimitive } from "radix-ui";
import type { ComponentPropsWithRef, ReactNode } from "react";
import { cx } from "../internal/cx.ts";

export const Drawer = DialogPrimitive.Root;
export const DrawerTrigger = DialogPrimitive.Trigger;
export const DrawerClose = DialogPrimitive.Close;

export type DrawerContentProps = Omit<ComponentPropsWithRef<typeof DialogPrimitive.Content>, "title"> & {
  /** Names the panel for assistive tech; not shown. */
  title: ReactNode;
  side?: "left" | "right";
  /** edge: flush with the side of the window. floating: a card that stands clear of the edges. */
  variant?: "edge" | "floating";
};

/**
 * A panel that slides in from an edge over the page, for navigation on a small screen or the details
 * of something on the page. Escape and a press outside close it, and focus stays inside while it is open.
 */
export function DrawerContent({
  title,
  side = "left",
  variant = "edge",
  children,
  className,
  ...props
}: DrawerContentProps) {
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="vr-dialog__overlay" />
      <DialogPrimitive.Content
        {...props}
        aria-describedby={undefined}
        data-side={side}
        className={cx("vr-drawer", variant === "floating" && "vr-drawer--floating", className)}
      >
        <DialogPrimitive.Title className="vr-visually-hidden">{title}</DialogPrimitive.Title>
        {children}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}
