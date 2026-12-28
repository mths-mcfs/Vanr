import { Dialog as DialogPrimitive } from "radix-ui";
import { type ComponentPropsWithRef, type ReactNode, useEffect, useRef } from "react";
import { cx } from "../internal/cx.ts";
import { OVERLAY_GLASS_OPTICS } from "../internal/overlay-glass.ts";
import { GlassLayer } from "../liquid-glass/index.ts";

export const Drawer = DialogPrimitive.Root;
export const DrawerTrigger = DialogPrimitive.Trigger;
export const DrawerClose = DialogPrimitive.Close;

export type DrawerContentProps = Omit<ComponentPropsWithRef<typeof DialogPrimitive.Content>, "title"> & {
  title: ReactNode;
  side?: "left" | "right";
  variant?: "edge" | "floating";
};

export function DrawerContent({
  title,
  side = "left",
  variant = "edge",
  children,
  className,
  ...props
}: DrawerContentProps) {
  const floating = variant === "floating";
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="vr-dialog__overlay" />
      <DialogPrimitive.Content
        {...props}
        aria-describedby={undefined}
        data-side={side}
        data-glass-host={floating ? "" : undefined}
        className={cx("vr-drawer", floating && "vr-drawer--floating", className)}
      >
        {floating && (
          <GlassLayer
            material="clear"
            blur={10.25}
            tint={0.82}
            restHeight={64}
            swell={false}
            pull={false}
            optics={OVERLAY_GLASS_OPTICS}
          />
        )}
        <DialogPrimitive.Title className="vr-visually-hidden">{title}</DialogPrimitive.Title>
        {floating ? <div className="vr-drawer__scroll">{children}</div> : children}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}

export type FloatingPanelProps = {
  label: string;
  onClose: () => void;
  children: ReactNode;
  className?: string;
  id?: string;
};

export function FloatingPanel({ label, onClose, children, className, id }: FloatingPanelProps) {
  const ref = useRef<HTMLDivElement>(null);
  const opener = useRef<Element | null>(null);
  useEffect(() => {
    const panel = ref.current;
    // Effect re-runs while panel is focused must not overwrite opener.
    if (panel?.contains(document.activeElement) !== true) opener.current = document.activeElement;
    panel?.focus();
    return () => {
      const at = document.activeElement;
      const from = opener.current;
      if (!(from instanceof HTMLElement) || !(at === document.body || panel?.contains(at))) return;
      queueMicrotask(() => {
        if (panel?.isConnected !== true) from.focus();
      });
    };
  }, []);
  return (
    <div
      ref={ref}
      id={id}
      role="dialog"
      aria-label={label}
      tabIndex={-1}
      data-side="right"
      data-state="open"
      data-glass-host=""
      className={cx("vr-drawer", "vr-drawer--floating", "vr-drawer--inline", className)}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        onClose();
      }}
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
      <div className="vr-drawer__scroll">{children}</div>
    </div>
  );
}
