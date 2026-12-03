// The steps of an ended run under the answer it posted: one quiet line, the steps read from the run when
// someone opens it, and the run panel for the whole of it.
import { Button, Icon } from "@vanr/ui";
import { ChevronRight } from "lucide-react";
import { useId, useState } from "react";
import { useFrameLayout } from "../../frame/hooks.ts";
import { SavedRunSteps } from "../../frame/RunStepsView.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useConversation } from "./context.tsx";

/** From a run's short preview to all of it, in the floating panel. */
export function RunDetails({ runId }: { runId: string }) {
  const t = useMessages("chat");
  const { openRunPanel } = useFrameLayout();
  return (
    <Button size="sm" className="chat-run-details" onClick={() => openRunPanel(runId)}>
      {t("run.details")}
    </Button>
  );
}

export function SavedSteps({ runId, count }: { runId: string; count: number }) {
  const t = useMessages("chat");
  const { workspaceId } = useConversation();
  const [open, setOpen] = useState(false);
  const panel = useId();
  return (
    <div className="chat-saved-steps" data-open={open || undefined}>
      <button
        type="button"
        className="chat-step__toggle"
        aria-expanded={open}
        aria-controls={panel}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon icon={ChevronRight} size="sm" className="chat-step__chevron" />
        {t("steps.show", { count })}
      </button>
      {open && (
        <div id={panel} className="chat-run-preview">
          <div className="chat-run-preview__steps">
            <SavedRunSteps workspaceId={workspaceId} runId={runId} />
          </div>
          <RunDetails runId={runId} />
        </div>
      )}
    </div>
  );
}
