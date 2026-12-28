import { useApiMutation } from "@vanr/client/react";
import type { Routine } from "@vanr/contract";
import { Switch } from "@vanr/ui";
import { ChevronLeft } from "lucide-react";
import { useCallback } from "react";
import { z } from "zod";
import { AppLink, useGo } from "../../../app/navigation.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useRelativeTime } from "../../../i18n/relative-time.tsx";
import { useOutcome } from "../issues/shared.tsx";

export const RoutineAddress = z.object({
  routine: z.string().min(1).optional(),
  view: z.enum(["new", "edit", "test", "graph", "versions"]).optional(),
  run: z.string().min(1).optional(),
});
export type RoutineAddress = z.infer<typeof RoutineAddress>;
export const LIST: RoutineAddress = {};

const searchOf = (address: RoutineAddress): Record<string, string> =>
  Object.fromEntries(Object.entries(address).filter(([, value]) => value !== undefined));

export function useRoutineGo(workspaceId: string) {
  const go = useGo();
  return useCallback(
    (address: RoutineAddress, options: { replace?: boolean } = {}) =>
      void go("routines", { workspaceId }, { search: searchOf(address), ...options }),
    [go, workspaceId],
  );
}

export function routineLink(workspaceId: string, address: RoutineAddress, className?: string) {
  return (
    <AppLink
      route="routines"
      params={{ workspaceId }}
      search={searchOf(address)}
      {...(className !== undefined && { className })}
    />
  );
}

export function BackLink({
  workspaceId,
  to,
  label,
}: {
  workspaceId: string;
  to: RoutineAddress;
  label: string;
}) {
  return (
    <AppLink className="work-routine-back" route="routines" params={{ workspaceId }} search={searchOf(to)}>
      <ChevronLeft size={15} aria-hidden="true" />
      {label}
    </AppLink>
  );
}

export function RoutineSwitch({
  workspaceId,
  routine,
  caption,
}: {
  workspaceId: string;
  routine: Routine;
  caption?: string;
}) {
  const t = useMessages("work");
  const outcome = useOutcome();
  const toggle = useApiMutation("setRoutineEnabled", {
    invalidates: () => [
      { method: "listRoutines" as const, args: { workspaceId } },
      { method: "listRoutineRuns" as const, args: { workspaceId, routineId: routine.id } },
    ],
    onError: (error) => outcome.failed(error),
  });
  return (
    <Switch
      className="work-routine-switch"
      label={
        caption ?? <span className="vr-visually-hidden">{t("recur.active", { name: routine.name })}</span>
      }
      {...(caption !== undefined && { labelPosition: "start" as const })}
      checked={routine.active}
      disabled={toggle.isPending}
      onCheckedChange={(active) =>
        toggle.mutate(
          { workspaceId, routineId: routine.id, body: { active } },
          {
            onSuccess: () =>
              outcome.done(t(active ? "recur.enabled" : "recur.disabled", { name: routine.name })),
          },
        )
      }
    />
  );
}

export function useLastResult(): (routine: Routine) => string {
  const t = useMessages("work");
  const ago = useRelativeTime();
  return (routine) =>
    routine.running
      ? t("recur.running")
      : routine.lastRun === null
        ? t("recur.neverRan")
        : t("recur.lastValue", {
            status: t(`recur.status.${routine.lastRun.status}`),
            when: ago(routine.lastRun.at),
          });
}
