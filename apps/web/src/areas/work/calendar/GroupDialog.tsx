// The calendar's dialogs are made of a group: the dialog is the raised box, its first row says what it is about
// (and holds the close button), then key-value rows, then the actions. A second group in the same dialog sits
// under its quiet label.
import { Button, Dialog, DialogClose, DialogContent, type DialogContentProps } from "@vanr/ui";
import { X } from "lucide-react";
import type { ReactNode } from "react";
import { useMessages } from "../../../i18n/react.tsx";

export function GroupDialog({
  title,
  onClose,
  size,
  onCloseAutoFocus,
  children,
}: {
  /** Names the dialog; the identity row shows it. */
  title: string;
  onClose: () => void;
  size?: "md" | "lg";
  onCloseAutoFocus?: DialogContentProps["onCloseAutoFocus"];
  children: ReactNode;
}) {
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        bare
        title={title}
        size={size ?? "md"}
        className="work-cal-dialog"
        {...(onCloseAutoFocus !== undefined && { onCloseAutoFocus })}
      >
        {children}
      </DialogContent>
    </Dialog>
  );
}

/** The close button at the end of a dialog's identity row. */
export function CloseButton() {
  const common = useMessages("common");
  return (
    <DialogClose asChild>
      <Button variant="ghost" size="sm" icon={<X size={16} />} aria-label={common("action.close")} />
    </DialogClose>
  );
}

/** A row of a group that is a sentence or a control rather than a key and its value. */
export function FreeRow({ tone, children }: { tone?: "muted" | "decision"; children: ReactNode }) {
  return (
    <div className="work-cal-free" data-tone={tone}>
      {children}
    </div>
  );
}
