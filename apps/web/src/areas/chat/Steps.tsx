// The steps of an ended run under the answer it posted, read from the run when someone opens them.
import { Icon } from "@vanr/ui";
import { ChevronRight } from "lucide-react";
import { useId, useState } from "react";
import { SavedRunSteps } from "../../frame/RunStepsView.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useConversation } from "./context.tsx";

export function SavedSteps({ runId, count }: { runId: string; count: number }) {
  const t = useMessages("chat");
  const { workspaceId } = useConversation();
  const [open, setOpen] = useState(false);
  const panel = useId();
  return (
    <div className="chat-saved-steps">
      <button
        type="button"
        className="chat-step__toggle chat-saved-steps__toggle"
        aria-expanded={open}
        aria-controls={panel}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon icon={ChevronRight} size="sm" className="chat-step__chevron" />
        {t("steps.show", { count })}
      </button>
      {open && (
        <div id={panel}>
          <SavedRunSteps workspaceId={workspaceId} runId={runId} />
        </div>
      )}
    </div>
  );
}
