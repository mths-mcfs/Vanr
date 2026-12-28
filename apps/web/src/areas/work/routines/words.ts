import type { RoutineTarget, RoutineTrigger } from "@vanr/contract";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useRuleWords } from "../calendar/EventDialog.tsx";
import { browserTimezone, describeRule } from "../time.ts";

export const ROUTINE_EVENTS = ["issue.created", "debate.concluded"] as const;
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
export const EVENT_TYPE = /^[a-z][a-z0-9_]{0,39}(\.[a-z][a-z0-9_]{0,39}){1,3}$/;

export function useTriggerText(): (trigger: RoutineTrigger) => string {
  const t = useMessages("work");
  const { locale } = useLocale();
  const words = useRuleWords();
  const when = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  return (trigger) => {
    switch (trigger.kind) {
      case "schedule": {
        // Include rule timezone when it differs from the viewer's.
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
