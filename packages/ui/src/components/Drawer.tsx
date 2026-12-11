import { Dialog as DialogPrimitive } from "radix-ui";
import { type ComponentPropsWithRef, type ReactNode, useEffect, useRef } from "react";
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
  /** Names the panel for assistive tech; not shown. */
  label: string;
  /** Escape inside the panel. */
  onClose: () => void;
  children: ReactNode;
  className?: string;
  id?: string;
};

/**
 * The floating drawer without the page taken over: it stands on the right of its positioned parent, what is
 * behind stays in use, and only Escape inside it closes it. It takes the focus and gives it back.
 */
export function FloatingPanel({ label, onClose, children, className, id }: FloatingPanelProps) {
  const ref = useRef<HTMLDivElement>(null);
  const opener = useRef<Element | null>(null);
  useEffect(() => {
    const panel = ref.current;
    // React may run the effect again with the panel already focused: that is not what opened it.
    if (panel?.contains(document.activeElement) !== true) opener.current = document.activeElement;
    panel?.focus();
    return () => {
      const at = document.activeElement;
      const from = opener.current;
      // The focus is given back only from here: wherever else the person went, it stays.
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
