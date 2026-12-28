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

export function CloseButton() {
  const common = useMessages("common");
  return (
    <DialogClose asChild>
      <Button variant="ghost" size="sm" icon={<X size={16} />} aria-label={common("action.close")} />
    </DialogClose>
  );
}

export function FreeRow({ tone, children }: { tone?: "muted" | "decision"; children: ReactNode }) {
  return (
    <div className="work-cal-free" data-tone={tone}>
      {children}
    </div>
  );
}
