import { isApiError } from "@vanr/client";
import { useApiMutation } from "@vanr/client/react";
import { can, type Role } from "@vanr/contract";
import { Button, ConfirmDialog, type WorkStatus } from "@vanr/ui";
import { useState } from "react";
import { useErrorMessage } from "../app/screens.tsx";
import { useOutcome } from "../areas/control/shared.tsx";
import { useMessages } from "../i18n/react.tsx";

const RUNNING = { status: "running", label: "run.running" } as const;
const BADGES: Record<
  string,
  { status: WorkStatus; label: "run.queued" | "run.running" | "run.approval" | "run.input" }
> = {
  queued: { status: "running", label: "run.queued" },
  paused_for_approval: { status: "awaiting-approval", label: "run.approval" },
  paused_for_input: { status: "awaiting-reply", label: "run.input" },
};

export const runBadge = (status: string) => BADGES[status] ?? RUNNING;

export function elapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return { minutes: Math.floor(seconds / 60), seconds: seconds % 60 };
}

export const mayStopRun = (
  me: { userId: string; role: Role },
  run: { ownerUserId: string | undefined; initiatedBy: string | null },
) => can(me.role, "manage_agents") || run.ownerUserId === me.userId || run.initiatedBy === me.userId;

export function useStopRun(workspaceId: string, onEnded: () => void) {
  const t = useMessages("chat");
  const outcome = useOutcome();
  const describe = useErrorMessage("chat");
  const cancel = useApiMutation("cancelRun", {
    invalidates: () => [{ method: "listChannelActiveRuns", args: { workspaceId } }],
  });
  const stop = (runId: string) =>
    cancel.mutate(
      { workspaceId, runId },
      {
        onError: (error) => {
          if (isApiError(error) && error.rawCode === "run.already_ended") {
            outcome.warn(t("run.alreadyEnded"));
            onEnded();
          } else outcome.warn(t("run.haltFailed", { error: describe(error) }));
        },
      },
    );
  return { stop, stopping: cancel.isPending };
}

export function StopRun({
  agent,
  stopping,
  onStop,
  className,
}: {
  agent: string;
  stopping: boolean;
  onStop: () => void;
  className?: string;
}) {
  const t = useMessages("chat");
  const [confirming, setConfirming] = useState(false);
  return (
    <ConfirmDialog
      open={confirming}
      onOpenChange={setConfirming}
      trigger={
        <Button size="sm" variant="ghost" className={className} loading={stopping}>
          {t("run.halt")}
        </Button>
      }
      title={t("run.haltTitle", { agent })}
      description={t("run.haltText")}
      confirmLabel={t("run.haltConfirm")}
      cancelLabel={t("run.haltKeep")}
      tone="danger"
      onConfirm={() => {
        setConfirming(false);
        onStop();
      }}
    />
  );
}
