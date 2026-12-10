// How a routine's triggers and target read: "Every weekday at 09:00 (Europe/Lisbon)" when the rule's zone isn't the
// viewer's, "when an issue is opened, filtered",
// "In #ops", "Starts Onboarding". A channel the person can't open is named as such, never by its id.
import type { RoutineTarget, RoutineTrigger } from "@vanr/contract";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useRuleWords } from "../calendar/EventDialog.tsx";
import { browserTimezone, describeRule } from "../time.ts";

export const ROUTINE_EVENTS = ["issue.created", "debate.concluded"] as const;
/** The domain events the workspace records that a routine may wait for; any other `<area>.<what>` is typed in. */
export const DOMAIN_EVENTS = [
  "base.row_created",
  "base.row_updated",
  "base.row_deleted",
  "base.rows_imported",
  "process.run_started",
  "process.run_completed",
  "process.run_failed",
  "process.run_canceled",
  "knowledge.premise_challenged",
] as const;
/** A domain event's type as the server takes it (`<area>.<what happened>`). */
export const EVENT_TYPE = /^[a-z][a-z0-9_]{0,39}(\.[a-z][a-z0-9_]{0,39}){1,3}$/;

export function useTriggerText(): (trigger: RoutineTrigger) => string {
  const t = useMessages("work");
  const { locale } = useLocale();
  const words = useRuleWords();
  const when = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  return (trigger) => {
    switch (trigger.kind) {
      case "schedule": {
        // A rule reads its hours in its own zone; one written in another zone than the viewer's names it, so the
        // hours aren't taken for the viewer's (the next run is always shown in the viewer's).
        const text = describeRule(trigger.rule, words, locale);
        return trigger.rule.timezone === browserTimezone()
          ? text
          : t("recur.when.zone", { when: text, zone: trigger.rule.timezone });
      }
      case "once":
        return t("recur.when.once", { when: when.format(new Date(trigger.at)) });
      case "event": {
        const known = ROUTINE_EVENTS.find((event) => event === trigger.event);
        const domain = DOMAIN_EVENTS.find((event) => event === trigger.event);
        return t("recur.when.event", {
          event:
            known !== undefined
              ? t(`recur.event.${known}`)
              : domain !== undefined
                ? t(`recur.domain.${domain}`)
                : t("recur.domain.other", { type: trigger.event }),
        });
      }
      case "email":
        return t(
          trigger.status === undefined || trigger.status === "active"
            ? "recur.when.email"
            : "recur.when.emailDown",
          {
            folder: trigger.folder,
          },
        );
      default:
        return t("recur.when.webhook");
    }
  };
}

/** All of a routine's triggers in one line; an event with a filter says so. */
export function useTriggersText(): (triggers: RoutineTrigger[]) => string {
  const t = useMessages("work");
  const one = useTriggerText();
  return (triggers) =>
    triggers
      .map((trigger) =>
        trigger.kind === "event" && trigger.filter !== undefined
          ? t("recur.when.filtered", { when: one(trigger) })
          : one(trigger),
      )
      .reduce((first, rest) => t("recur.when.join", { first, rest }));
}

export function useTargetText(): (
  target: RoutineTarget,
  channelName: (id: string) => string | undefined,
  processName?: (id: string) => string | undefined,
) => string {
  const t = useMessages("work");
  return (target, channelName, processName) => {
    if (target.kind === "process") {
      const name = processName?.(target.processId);
      return name === undefined ? t("recur.where.process") : t("recur.where.processNamed", { process: name });
    }
    if (target.kind === "channel") {
      const name = channelName(target.channelId);
      return name === undefined
        ? t("recur.where.channelHidden")
        : t("recur.where.channel", { channel: name });
    }
    if (target.kind === "debate" && target.sectorIds?.length) return t("recur.where.debateSectors");
    return t(`recur.where.${target.kind}`);
  };
}
