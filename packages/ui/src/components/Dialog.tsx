import { X } from "lucide-react";
import { AlertDialog as AlertPrimitive, Dialog as DialogPrimitive } from "radix-ui";
import type { ComponentPropsWithRef, ReactNode } from "react";
import { cx } from "../internal/cx.ts";
import { GlassLayer, type GlassOptics } from "../liquid-glass/index.ts";
import { Button } from "./Button.tsx";
import { Icon } from "./Icon.tsx";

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

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;

export type DialogContentProps = Omit<ComponentPropsWithRef<typeof DialogPrimitive.Content>, "title"> & {
  title: ReactNode;
  description?: ReactNode;
  /** Buttons at the bottom, usually a cancel and a primary action. */
  footer?: ReactNode;
  size?: "sm" | "md" | "lg";
} & (
    | {
        /** Accessible name of the close button, in the interface language. */
        closeLabel: string;
        bare?: false;
      }
    /** No header: the title is for assistive tech only. For a dialog that is one field and its list. */
    | { bare: true; closeLabel?: never }
  );

export function DialogContent({
  title,
  description,
  closeLabel = "",
  footer,
  size = "md",
  bare = false,
  children,
  className,
  ...props
}: DialogContentProps) {
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="vr-dialog__overlay" />
      <DialogPrimitive.Content
        {...props}
        {...(description === undefined && { "aria-describedby": undefined })}
        data-glass-host=""
        data-bare={bare || undefined}
        className={cx("vr-dialog", `vr-dialog--${size}`, className)}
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
        {bare ? (
          <DialogPrimitive.Title className="vr-visually-hidden">{title}</DialogPrimitive.Title>
        ) : (
          <header className="vr-dialog__header">
            <DialogPrimitive.Title className="vr-dialog__title">{title}</DialogPrimitive.Title>
            <DialogPrimitive.Close asChild>
              <Button variant="ghost" size="sm" icon={<Icon icon={X} />} aria-label={closeLabel} />
            </DialogPrimitive.Close>
          </header>
        )}
        {description !== undefined && (
          <DialogPrimitive.Description className="vr-dialog__description">
            {description}
          </DialogPrimitive.Description>
        )}
        {children !== undefined && <div className="vr-dialog__body">{children}</div>}
        {footer !== undefined && <footer className="vr-dialog__footer">{footer}</footer>}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}

export type ConfirmDialogProps = {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Element that opens the dialog, rendered as-is. */
  trigger?: ReactNode;
  title: ReactNode;
  description: ReactNode;
  confirmLabel: string;
  cancelLabel: string;
  onConfirm: () => void;
  /** "danger" for actions that delete or cannot be undone. */
  tone?: "default" | "danger";
  /** Keeps the dialog open with a busy confirm button while the action runs. */
  confirming?: boolean;
  /**
   * Where the focus goes when it closes, for a dialog opened without `trigger` (the default sends it
   * to the element focused before it opened, which may be gone by then).
   */
  returnFocus?: () => void;
};

/** Asks before an action. Escape and the cancel button close it; focus starts on cancel. */
export function ConfirmDialog({
  open,
  defaultOpen,
  onOpenChange,
  trigger,
  title,
  description,
  confirmLabel,
  cancelLabel,
  onConfirm,
  tone = "default",
  confirming,
  returnFocus,
}: ConfirmDialogProps) {
  return (
    <AlertPrimitive.Root
      {...(open !== undefined && { open })}
      {...(defaultOpen !== undefined && { defaultOpen })}
      {...(onOpenChange !== undefined && { onOpenChange })}
    >
      {trigger !== undefined && <AlertPrimitive.Trigger asChild>{trigger}</AlertPrimitive.Trigger>}
      <AlertPrimitive.Portal>
        <AlertPrimitive.Overlay className="vr-dialog__overlay" />
        <AlertPrimitive.Content
          data-glass-host=""
          className="vr-dialog vr-dialog--sm"
          data-tone={tone}
          {...(returnFocus !== undefined && {
            onCloseAutoFocus: (event: Event) => {
              event.preventDefault();
              returnFocus();
            },
          })}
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
          <header className="vr-dialog__header">
            <AlertPrimitive.Title className="vr-dialog__title">{title}</AlertPrimitive.Title>
          </header>
          <div className="vr-dialog__body">
            <AlertPrimitive.Description className="vr-dialog__description">
              {description}
            </AlertPrimitive.Description>
          </div>
          <footer className="vr-dialog__footer">
            <AlertPrimitive.Cancel asChild>
              <Button variant="secondary">{cancelLabel}</Button>
            </AlertPrimitive.Cancel>
            <AlertPrimitive.Action
              asChild
              onClick={(event) => {
                // Caller-managed open/busy flows decide when the action is complete.
                if (open !== undefined || confirming !== undefined) event.preventDefault();
              }}
            >
              <Button
                variant={tone === "danger" ? "danger" : "primary"}
                loading={confirming}
                onClick={onConfirm}
              >
                {confirmLabel}
              </Button>
            </AlertPrimitive.Action>
          </footer>
        </AlertPrimitive.Content>
      </AlertPrimitive.Portal>
    </AlertPrimitive.Root>
  );
}
