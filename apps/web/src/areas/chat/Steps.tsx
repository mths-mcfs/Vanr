import { useApiQuery } from "@vanr/client/react";
import { Button, Icon } from "@vanr/ui";
import { Check, ChevronRight } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { useFrameLayout } from "../../frame/hooks.ts";
import { SavedRunSteps, stepsOf } from "../../frame/RunStepsView.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useConversation } from "./context.tsx";
import { ToolOutputCards } from "./ToolCards.tsx";

function SavedToolCards({ workspaceId, runId }: { workspaceId: string; runId: string }) {
  const run = useApiQuery("getRun", { workspaceId, runId });
  const steps = useMemo(() => (run.data === undefined ? [] : stepsOf(run.data.steps)), [run.data]);
  if (steps.length === 0) return null;
  return <ToolOutputCards steps={steps} />;
}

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
        className="chat-step__toggle chat-saved-steps__toggle"
        aria-expanded={open}
        aria-controls={panel}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon icon={Check} size="sm" />
        {t("steps.show", { count })}
        <Icon icon={ChevronRight} size="sm" className="chat-step__chevron" />
      </button>
      {open && (
        <div id={panel} className="chat-run-preview">
          <div className="chat-run-preview__steps">
            <SavedRunSteps workspaceId={workspaceId} runId={runId} />
          </div>
          <SavedToolCards workspaceId={workspaceId} runId={runId} />
          <RunDetails runId={runId} />
        </div>
      )}
    </div>
  );
}
