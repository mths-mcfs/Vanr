// What the routines' views share: the address of each view in the query string, the way back from a sub-view, the
// switch that turns a routine on and off, and how its last result reads.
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

/**
 * Where the screen is: the list (nothing), a new routine (`view=new`), one routine (`routine`), and that routine's
 * editor, test, graph or versions (`view`) or one of its runs (`run`).
 */
export const RoutineAddress = z.object({
  routine: z.string().min(1).optional(),
  view: z.enum(["new", "edit", "test", "graph", "versions"]).optional(),
  run: z.string().min(1).optional(),
});
export type RoutineAddress = z.infer<typeof RoutineAddress>;
export const LIST: RoutineAddress = {};

/** An address as the query string carries it: only the parts that are set. */
const searchOf = (address: RoutineAddress): Record<string, string> =>
  Object.fromEntries(Object.entries(address).filter(([, value]) => value !== undefined));

/** Moves the screen to another of its views. */
export function useRoutineGo(workspaceId: string) {
  const go = useGo();
  return useCallback(
    (address: RoutineAddress, options: { replace?: boolean } = {}) =>
      void go("routines", { workspaceId }, { search: searchOf(address), ...options }),
    [go, workspaceId],
  );
}

/** The element a row is a link with: the screen at another of its views. */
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

/** The quiet way back from a view to the one it opened from. */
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

/**
 * Turns a routine on or off. In a list row its name is only heard; on a routine's own view it shows a caption at
 * its start.
 */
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

/** How a routine's last run went, in a few words: running now, never ran, or its result and when. */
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
