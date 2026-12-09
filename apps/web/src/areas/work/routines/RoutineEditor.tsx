// A routine's editor, new or existing: its name, the instruction (it answers through the workspace's Principal
// Agent, or through the agent an older routine was made with; a sector's process runs with no agent),
// what makes it run (up to 8 triggers: a schedule in plain words read back by the server with its next run, an
// email in one of the agent's inboxes, a call to its web address, and any number of events, each with a filter:
// an issue or a debate, or any domain event the workspace records, such as a Base's row or a process run),
// where it answers, which process of a sector it starts (with the run's input mapped from what fired it) or which
// of the person's sectors debate it (the Principal Agent sums the debate up), its
// limits, how a failure is told and whether each write asks first. A new one is created off
// unless the person turns it on here. An existing one is saved as a draft (what's published keeps running) or
// published as its next version, over the version the screen opened.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type {
  ActorRef,
  Channel,
  Process,
  Routine,
  RoutineContent,
  RoutineEventFilter,
  RoutinePolicy,
  RoutineTarget,
  RoutineTrigger,
} from "@vanr/contract";
import {
  Button,
  Callout,
  Checkbox,
  Dialog,
  DialogContent,
  Field,
  Input,
  Select,
  SelectItem,
  Textarea,
} from "@vanr/ui";
import { Plus, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { type Actors, actorValue, useOutcome } from "../issues/shared.tsx";
import { decimalMark, formatLimit, readLimit } from "../limits.ts";
import { browserTimezone } from "../time.ts";
import { type RoutineProcesses, useOfferedProcesses, useRoutineProcesses } from "./processes.ts";
import { useSeatableSectors } from "./sectors.ts";
import { DOMAIN_EVENTS, EVENT_TYPE, ROUTINE_EVENTS, useTriggerText } from "./words.ts";

export const ROUTINE_NAME_MAX = 120;
export const INSTRUCTION_MAX = 10_000;
export const TRIGGERS_MAX = 8;
const PHRASE_MAX = 300;
const PHRASE_PAUSE_MS = 400;
const FILTER_MAX = 200;
/** The author select's "no filter" value: never a person or an agent (those read `person:` / `agent:`). */
const ANYONE = "anyone";
/** The author select's value for a filter saved with several authors: kept as it is until changed. */
const SEVERAL = "several";
/** The domain event select's "type it in" value: never an event type (those have a dot). */
const CUSTOM = "custom";
const EVENT_TYPE_MAX = 163;
/** Sectors at a debate routine's table, and its rounds of challenge (the server's limits). */
const DEBATE_SECTORS_MAX = 8;
const DEBATE_ROUNDS = [1, 2, 3, 5, 10] as const;

/** `domain`: an event trigger on a domain event (a Base's row, a process run, a challenged premise). */
const KINDS = ["schedule", "event", "domain", "email", "webhook"] as const;
type Kind = (typeof KINDS)[number];
/** Kinds a routine has at most one of. */
const SINGLE: readonly Kind[] = ["schedule", "email", "webhook"];
const TARGETS = ["dm", "channel", "file", "process", "debate"] as const;
/**
 * "kept": a target this form doesn't set up (a new thread, a debate between agents made before sectors sat at
 * debates), kept as it is until changed.
 */
type TargetKind = (typeof TARGETS)[number] | "kept";

/** The server's defaults, shown so the person sees what they change. */
const DEFAULT_POLICY: RoutinePolicy = {
  missed: "once",
  missedWindowMin: 60,
  overlap: "skip",
  maxCostUsd: 2,
  maxSteps: 12,
  maxMinutes: 30,
  retries: 2,
  pauseAfterFailures: 3,
  alert: "dm",
  review: false,
};
const NUMBERS = [
  // Any amount: a step of 0.01 from 0.01 trips the browser's own check on round sums.
  { key: "maxCostUsd", min: 0.01, max: 100, step: "any" },
  { key: "maxSteps", min: 1, max: 50, step: 1 },
  { key: "maxMinutes", min: 1, max: 240, step: 1 },
  { key: "retries", min: 0, max: 5, step: 1 },
  { key: "pauseAfterFailures", min: 0, max: 20, step: 1 },
] as const;
type NumberKey = (typeof NUMBERS)[number]["key"];

const NUMBER_LABEL = {
  maxCostUsd: "recur.form.maxCost",
  maxSteps: "recur.form.maxSteps",
  maxMinutes: "recur.form.maxMinutes",
  retries: "recur.form.retries",
  pauseAfterFailures: "recur.form.pauseAfter",
} as const;

/** One trigger as the form holds it; `saved` is the trigger it was opened with (kept when nothing replaces it). */
type TriggerDraft = {
  id: number;
  kind: Kind;
  saved?: RoutineTrigger;
  phrase: string;
  event: string;
  /** A domain event typed in, not one of the list. */
  custom: boolean;
  authors: string[];
  labels: string;
  match: string;
  accountId: string;
  folder: string;
  from: string;
};

/** The fields a kept draft carries when it changed them (E13), with the label the warning names them by. */
const FIELDS = {
  name: "recur.form.name",
  prompt: "recur.form.instruction",
  agentId: "recur.form.agent",
  target: "recur.form.target",
  triggers: "recur.form.triggers",
} as const;
/** Each policy setting is a field of its own. */
const POLICY_FIELDS = {
  ...NUMBER_LABEL,
  missed: "recur.form.missed",
  missedWindowMin: "recur.form.missed",
  overlap: "recur.form.overlap",
  alert: "recur.form.alert",
  review: "recur.form.review",
} as const;
type FieldLabel = (typeof FIELDS)[keyof typeof FIELDS] | (typeof POLICY_FIELDS)[keyof typeof POLICY_FIELDS];
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, each) =>
    each && typeof each === "object" && !Array.isArray(each)
      ? Object.fromEntries(Object.entries(each).sort(([a], [b]) => (a < b ? -1 : 1)))
      : each,
  );

let nextDraftId = 0;
function draftOf(kind: Kind, saved?: RoutineTrigger): TriggerDraft {
  const filter = saved?.kind === "event" ? saved.filter : undefined;
  const event =
    saved?.kind === "event" ? saved.event : kind === "domain" ? DOMAIN_EVENTS[0] : ROUTINE_EVENTS[0];
  return {
    id: nextDraftId++,
    kind,
    ...(saved !== undefined && { saved }),
    phrase: "",
    event,
    custom: kind === "domain" && !(DOMAIN_EVENTS as readonly string[]).includes(event),
    authors: filter?.authors ?? [],
    labels: filter?.labels?.join(", ") ?? "",
    match: filter?.match ?? "",
    accountId: saved?.kind === "email" ? saved.accountId : "",
    folder: saved?.kind === "email" ? saved.folder : "INBOX",
    from: saved?.kind === "email" ? (saved.filter?.from?.join(", ") ?? "") : "",
  };
}
const kindOf = (trigger: RoutineTrigger): Kind =>
  trigger.kind === "once"
    ? "schedule"
    : trigger.kind === "event" && !(ROUTINE_EVENTS as readonly string[]).includes(trigger.event)
      ? "domain"
      : trigger.kind;
const listOf = (text: string) =>
  text
    .split(",")
    .map((each) => each.trim())
    .filter((each) => each !== "");

/**
 * What a trigger's filter can meet in a listed domain event, picked from the list or typed in by its name: their
 * payloads carry no labels or text, and a challenged premise has no actor. An issue's or debate's event, or any
 * other typed in, may carry any.
 */
function filtersOf(row: Pick<TriggerDraft, "kind" | "event">) {
  const event = row.event.trim();
  if (row.kind !== "domain" || !(DOMAIN_EVENTS as readonly string[]).includes(event))
    return { authors: true, text: true };
  return { authors: event !== "knowledge.premise_challenged", text: false };
}
/** Moving to an event that can't meet a filter drops it: it would never let the routine run. */
function unmetFilters(event: string): Partial<TriggerDraft> {
  const next = filtersOf({ kind: "domain", event });
  return { ...(!next.authors && { authors: [] }), ...(!next.text && { labels: "", match: "" }) };
}

/** One field of a process run's input and the path in what fired the routine it is read from. */
type MappingRow = { id: number; field: string; path: string };
/** A run input's field, and a path's steps (`event.subjectId`), as the server takes them. */
const INPUT_FIELD = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const PATH_STEP = /^[A-Za-z0-9_-]{1,64}$/;
const PATH_DEPTH = 12;
export const MAPPING_MAX = 50;
const validPath = (path: string) => {
  const steps = path.split(".");
  return steps.length <= PATH_DEPTH && steps.every((step) => PATH_STEP.test(step));
};
/** Nothing typed in a row: it doesn't count. */
const blankRow = (row: MappingRow) => row.field.trim() === "" && row.path.trim() === "";
const rowValid = (row: MappingRow) => INPUT_FIELD.test(row.field.trim()) && validPath(row.path.trim());

/** The value once it stopped changing for `ms`: a phrase is read when the person pauses. */
export function useSettled(value: string, ms: number): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

export function RoutineEditor({
  workspaceId,
  actors,
  channels,
  routine,
  onClose,
}: {
  workspaceId: string;
  actors: Actors;
  channels: Channel[];
  /** The routine to edit; without it, a new one. */
  routine?: Routine;
  onClose: () => void;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const { locale } = useLocale();
  const mark = decimalMark(locale);
  const describe = useErrorMessage("work");
  const outcome = useOutcome();
  const triggerText = useTriggerText();
  // An existing routine opens on its draft when it has one, otherwise on what's published.
  const start: RoutineContent | undefined = routine?.draft ?? routine;
  const startPolicy = start?.policy ?? DEFAULT_POLICY;
  const [name, setName] = useState(start?.name ?? "");
  // A new routine names no agent: the server gives it the Principal Agent (or none, for a sector's process). An
  // existing one keeps the agent it was made with.
  const agentId = start?.agentId ?? null;
  const agentList = useApiQuery("listAgents", { workspaceId });
  const principalId = agentList.data?.find((agent) => agent.isPrimary && agent.archivedAt === null)?.id;
  const [prompt, setPrompt] = useState(start?.prompt ?? "");
  const [rows, setRows] = useState<TriggerDraft[]>(() =>
    start === undefined ? [draftOf("schedule")] : start.triggers.map((each) => draftOf(kindOf(each), each)),
  );
  const startTarget = start?.target;
  const sectorDebate = startTarget?.kind === "debate" && (startTarget.sectorIds?.length ?? 0) > 0;
  const [keptTarget] = useState(() =>
    (startTarget?.kind === "debate" && !sectorDebate) || startTarget?.kind === "conversation"
      ? startTarget
      : undefined,
  );
  const [targetKind, setTargetKind] = useState<TargetKind>(
    keptTarget !== undefined
      ? "kept"
      : startTarget?.kind === "channel" ||
          startTarget?.kind === "file" ||
          startTarget?.kind === "process" ||
          startTarget?.kind === "debate"
        ? startTarget.kind
        : "dm",
  );
  const [debateSectors, setDebateSectors] = useState<string[]>(
    startTarget?.kind === "debate" ? (startTarget.sectorIds ?? []) : [],
  );
  const [debateRounds, setDebateRounds] = useState(
    startTarget?.kind === "debate" ? startTarget.roundLimit : 1,
  );
  const seatable = useSeatableSectors(workspaceId, targetKind === "debate");
  const [processId, setProcessId] = useState(startTarget?.kind === "process" ? startTarget.processId : "");
  const [mapping, setMapping] = useState<MappingRow[]>(() =>
    startTarget?.kind === "process"
      ? Object.entries(startTarget.inputMapping).map(([field, path]) => ({ id: nextDraftId++, field, path }))
      : [],
  );
  const processes = useRoutineProcesses(
    workspaceId,
    targetKind === "process" || routine?.target.kind === "process",
  );
  const offered = useOfferedProcesses(workspaceId, processes, targetKind === "process");
  // Saved and published over the version and draft the editor opened, even if the list reads newer ones meanwhile.
  // A draft a publication overtook goes over the current version once the person keeps it as the form has it now.
  const [baseVersion] = useState(routine?.draft?.baseVersion ?? routine?.version);
  const [draftRevision] = useState(routine?.draft?.revision ?? null);
  const behind = routine !== undefined && draftRevision !== null && baseVersion !== routine.version;
  // The draft's own base, however many versions came after it: the newest 100 may not hold it.
  const baseRead = useApiQuery(
    "getRoutineVersion",
    { workspaceId, routineId: routine?.id ?? "", n: String(baseVersion) },
    { enabled: behind },
  );
  const [kept, setKept] = useState<string | null>(null);
  const [channelId, setChannelId] = useState(
    startTarget?.kind === "channel"
      ? startTarget.channelId
      : (channels.find((channel) => channel.isMember)?.id ?? ""),
  );
  const [policy, setPolicy] = useState<RoutinePolicy>(startPolicy);
  // The limits stay as typed until the routine is sent: a half-typed "1." is not 1 yet.
  const [limitText, setLimitText] = useState<Record<NumberKey, string>>(() => ({
    maxCostUsd: formatLimit(startPolicy.maxCostUsd, mark),
    maxSteps: String(startPolicy.maxSteps),
    maxMinutes: String(startPolicy.maxMinutes),
    retries: String(startPolicy.retries),
    pauseAfterFailures: String(startPolicy.pauseAfterFailures),
  }));
  const limits = Object.fromEntries(
    NUMBERS.map((each) => [each.key, readLimit(limitText[each.key], each, mark)]),
  ) as Record<NumberKey, number | undefined>;
  const limitsValid = NUMBERS.every((each) => limits[each.key] !== undefined);
  const [active, setActive] = useState(false);
  // An older routine made with another agent than the Principal Agent still runs through it: said, not offered.
  const legacyAgent =
    agentId !== null && principalId !== undefined && agentId !== principalId ? agentId : null;
  // The inbox is read as the agent the routine answers through.
  const mailAgent = agentId ?? principalId ?? "";
  const timezone = browserTimezone();

  // One schedule and one inbox at most: their reads belong to that row.
  const scheduleRow = rows.find((row) => row.kind === "schedule");
  const emailRow = rows.find((row) => row.kind === "email");
  const phrase = scheduleRow?.phrase.trim() ?? "";
  const settled = useSettled(phrase, PHRASE_PAUSE_MS);
  const parsed = useApiQuery(
    "parseRoutineSchedule",
    { workspaceId, body: { phrase: settled, timezone } },
    { enabled: scheduleRow !== undefined && settled !== "" },
  );
  const mailboxes = useApiQuery(
    "getAgentMail",
    { workspaceId, agentId: mailAgent },
    { enabled: emailRow !== undefined && mailAgent !== "", retry: false },
  );
  const readable = (mailboxes.data ?? []).filter((box) => box.level !== "none");

  const refresh = () => [
    { method: "listRoutines" as const, args: { workspaceId } },
    ...(routine === undefined
      ? []
      : [
          { method: "listRoutineRuns" as const, args: { workspaceId, routineId: routine.id } },
          { method: "listRoutineVersions" as const, args: { workspaceId, routineId: routine.id } },
        ]),
  ];
  const create = useApiMutation("createRoutine", { invalidates: refresh });
  const saveDraft = useApiMutation("saveRoutineDraft", { invalidates: refresh });
  const publish = useApiMutation("updateRoutine", { invalidates: refresh });
  const discard = useApiMutation("discardRoutineDraft", { invalidates: refresh });
  const busy = create.isPending || saveDraft.isPending || publish.isPending || discard.isPending;
  const failure = [create, saveDraft, publish, discard].find((each) => each.isError)?.error;
  const when = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });

  const resolve = (row: TriggerDraft): RoutineTrigger | undefined => {
    switch (row.kind) {
      case "schedule":
        if (row.phrase.trim() === "")
          return row.saved?.kind === "schedule" || row.saved?.kind === "once" ? row.saved : undefined;
        return settled !== "" && settled === row.phrase.trim() && parsed.data?.ok === true
          ? (parsed.data.trigger ?? undefined)
          : undefined;
      case "event":
      case "domain": {
        const event = row.event.trim();
        if (row.kind === "domain" && !EVENT_TYPE.test(event)) return undefined;
        const labels = listOf(row.labels);
        // A field left as it opened goes back exactly as saved (a label with a comma, a match with spaces).
        const kept = row.saved?.kind === "event" ? row.saved.filter : undefined;
        const asked: RoutineEventFilter = {
          ...(row.authors.length > 0 && { authors: row.authors }),
          ...(labels.length > 0 && { labels }),
          ...(row.match.trim() !== "" && { match: row.match.trim() }),
          ...(kept?.labels !== undefined && row.labels === kept.labels.join(", ") && { labels: kept.labels }),
          ...(kept?.match !== undefined && row.match === kept.match && { match: kept.match }),
        };
        // A field the event can't meet is never sent anew: only one saved on this same event, left as it was,
        // goes back as it is (shown, to be seen and cleared).
        const meets = filtersOf(row);
        const asSaved = row.saved?.kind === "event" && row.saved.event === event ? kept : undefined;
        const filter = Object.fromEntries(
          Object.entries(asked).filter(
            ([key, value]) =>
              (key === "authors" ? meets.authors : meets.text) ||
              canonical(value) === canonical(asSaved?.[key as keyof RoutineEventFilter]),
          ),
        ) as RoutineEventFilter;
        return { kind: "event", event, ...(Object.keys(filter).length > 0 && { filter }) };
      }
      case "email": {
        const senders = listOf(row.from);
        const kept = row.saved?.kind === "email" ? row.saved.filter : undefined;
        const filter = { ...kept, ...(senders.length > 0 ? { from: senders } : { from: undefined }) };
        const clean = Object.fromEntries(Object.entries(filter).filter(([, value]) => value !== undefined));
        // A box picked for another agent doesn't count for this one.
        return !readable.some((box) => box.accountId === row.accountId) || row.folder.trim() === ""
          ? undefined
          : {
              kind: "email",
              accountId: row.accountId,
              folder: row.folder.trim(),
              ...(Object.keys(clean).length > 0 && { filter: clean }),
            };
      }
      default:
        return { kind: "webhook" };
    }
  };
  const resolved = rows.map(resolve);
  const triggers = resolved.every((each) => each !== undefined) ? resolved : undefined;
  const filled = mapping.filter((row) => !blankRow(row));
  const mappingValid =
    filled.every(rowValid) &&
    new Set(filled.map((row) => row.field.trim())).size === filled.length &&
    filled.length <= MAPPING_MAX;
  const target: RoutineTarget | undefined =
    targetKind === "channel"
      ? channelId === ""
        ? undefined
        : { kind: "channel", channelId }
      : targetKind === "process"
        ? processId === "" || !mappingValid
          ? undefined
          : {
              kind: "process",
              processId,
              inputMapping: Object.fromEntries(filled.map((row) => [row.field.trim(), row.path.trim()])),
            }
        : targetKind === "debate"
          ? debateSectors.length === 0
            ? undefined
            : { kind: "debate", agentIds: [], sectorIds: debateSectors, roundLimit: debateRounds }
          : targetKind === "kept"
            ? keptTarget
            : { kind: targetKind };
  const noTool = targetKind === "file" || targetKind === "process" || target?.kind === "debate";
  const content = () =>
    triggers === undefined || target === undefined
      ? undefined
      : {
          name: name.trim(),
          // A sector's process runs with no agent; anything else keeps its agent, or gets the Principal Agent.
          agentId: target.kind === "process" ? null : agentId,
          prompt: prompt.trim(),
          triggers,
          target,
          policy: {
            ...policy,
            ...(limits as Record<NumberKey, number>),
            review: noTool ? false : policy.review,
            alert: policy.alert === "channel" && targetKind !== "channel" ? "dm" : policy.alert,
          },
        };

  // E13: what the form sends, against the draft's base and the newer version. The fields both changed are named
  // before keeping, and one more such field asks to keep again.
  const base = baseRead.data?.content;
  const sent = content();
  const differ = (a: unknown, b: unknown) => canonical(a) !== canonical(b);
  const pairs: [FieldLabel, unknown, unknown, unknown][] =
    sent && base && routine
      ? [
          ...(Object.keys(FIELDS) as (keyof typeof FIELDS)[]).map(
            (field): [FieldLabel, unknown, unknown, unknown] => [
              FIELDS[field],
              sent[field],
              base[field],
              routine[field],
            ],
          ),
          ...(Object.keys(POLICY_FIELDS) as (keyof typeof POLICY_FIELDS)[]).map(
            (key): [FieldLabel, unknown, unknown, unknown] => [
              POLICY_FIELDS[key],
              sent.policy[key],
              base.policy[key],
              routine.policy[key],
            ],
          ),
        ]
      : [];
  const both = [
    ...new Set(
      pairs.filter(([, s, b, c]) => differ(s, b) && differ(c, b) && differ(s, c)).map(([label]) => label),
    ),
  ];
  const keeping = `${routine?.version}:${both.join()}`;
  const overtaken = behind && kept !== keeping;
  const editVersion = behind && !overtaken ? routine?.version : baseVersion;
  // A draft kept over a newer version is rebased by the server: a target left as in the draft's base becomes the
  // newer version's. The routine's sector follows the target that will run, not the one the form shows.
  const effectiveTarget =
    behind && routine !== undefined && base != null && target !== undefined && !differ(target, base.target)
      ? routine.target
      : target;
  const started =
    effectiveTarget?.kind === "process" ? processes.process(effectiveTarget.processId) : undefined;
  // The routine belongs to the sector of the process it starts: set with the routine, not with a draft. The
  // server checks a draft's process against the routine's sector as it is, so a move is only published.
  const moves = started !== undefined && started.sectorId !== (routine?.sectorId ?? null);
  const sector = moves ? { sectorId: started.sectorId } : {};
  const ready =
    name.trim() !== "" &&
    prompt.trim() !== "" &&
    triggers !== undefined &&
    target !== undefined &&
    limitsValid &&
    !overtaken &&
    !busy;

  const submit = (how: "create" | "draft" | "publish") => {
    const body = content();
    if (!ready || body === undefined) return;
    if (routine === undefined || how === "create") {
      create.mutate(
        { workspaceId, body: { ...body, active, ...sector } },
        {
          onSuccess: (made) => {
            outcome.done(t("recur.form.created", { name: made.name }));
            onClose();
          },
        },
      );
      return;
    }
    const routineId = routine.id;
    if (how === "draft") {
      saveDraft.mutate(
        { workspaceId, routineId, body: { ...body, version: editVersion, draftRevision } },
        {
          onSuccess: (saved) => {
            outcome.done(t("recur.form.draftSaved", { name: saved.name }));
            onClose();
          },
        },
      );
      return;
    }
    // Published over the version this screen opened, clearing the draft it opened in the same request: another
    // publication or draft save in between asks to reload.
    publish.mutate(
      {
        workspaceId,
        routineId,
        body: {
          ...body,
          ...sector,
          version: editVersion,
          ...(draftRevision === null ? {} : { draftRevision }),
        },
      },
      {
        onSuccess: (saved) => {
          outcome.done(t("recur.form.published", { name: saved.name, n: saved.version }));
          onClose();
        },
      },
    );
  };

  const change = (id: number, patch: Partial<TriggerDraft>) =>
    setRows(rows.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  const taken = (kind: Kind, except?: number) =>
    SINGLE.includes(kind) && rows.some((row) => row.kind === kind && row.id !== except);
  const freeKind = KINDS.find((kind) => !taken(kind)) ?? "event";

  const scheduleHint = (row: TriggerDraft) => {
    if (row.phrase.trim() === "")
      return row.saved?.kind === "schedule" || row.saved?.kind === "once"
        ? t("recur.form.scheduleKeep", { text: triggerText(row.saved) })
        : t("recur.form.scheduleHint");
    if (settled === "" || parsed.isPending || parsed.data === undefined) return t("recur.form.scheduleHint");
    return parsed.data.ok && parsed.data.trigger !== null
      ? t("recur.form.scheduleNext", {
          text: triggerText(parsed.data.trigger),
          when:
            parsed.data.upcomingFireTimes[0] === undefined
              ? ""
              : when.format(new Date(parsed.data.upcomingFireTimes[0])),
        })
      : undefined;
  };
  const scheduleWrong = phrase !== "" && parsed.data !== undefined && !parsed.data.ok && settled === phrase;
  const scheduleFailed = phrase !== "" && settled !== "" && parsed.isError && parsed.data === undefined;

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        size="lg"
        title={routine === undefined ? t("recur.new") : t("recur.editTitle", { name: routine.name })}
        closeLabel={common("action.close")}
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>
              {common("action.cancel")}
            </Button>
            {routine !== undefined && draftRevision !== null && (
              <Button
                variant="ghost"
                loading={discard.isPending}
                disabled={busy}
                onClick={() =>
                  discard.mutate(
                    { workspaceId, routineId: routine.id, query: { revision: draftRevision } },
                    {
                      onSuccess: () => {
                        outcome.done(t("recur.form.draftDiscarded", { name: routine.name }));
                        onClose();
                      },
                    },
                  )
                }
              >
                {t("recur.form.discardDraft")}
              </Button>
            )}
            {routine === undefined ? (
              <Button
                variant="primary"
                type="submit"
                form="work-routine-editor"
                disabled={!ready}
                loading={create.isPending}
              >
                {t("recur.form.create")}
              </Button>
            ) : (
              <>
                <Button
                  disabled={!ready || moves}
                  loading={saveDraft.isPending}
                  onClick={() => submit("draft")}
                >
                  {t("recur.form.saveDraft")}
                </Button>
                <Button
                  variant="primary"
                  type="submit"
                  form="work-routine-editor"
                  disabled={!ready}
                  loading={publish.isPending}
                >
                  {t("recur.form.publish")}
                </Button>
              </>
            )}
          </>
        }
      >
        <form
          id="work-routine-editor"
          className="work-form"
          onSubmit={(submitted) => {
            submitted.preventDefault();
            submit(routine === undefined ? "create" : "publish");
          }}
        >
          {routine !== undefined && overtaken ? (
            <Callout
              tone="warning"
              actions={
                <Button size="sm" disabled={!baseRead.isSuccess} onClick={() => setKept(keeping)}>
                  {t("recur.form.keepDraft")}
                </Button>
              }
            >
              {t("recur.form.draftOvertaken", { base: baseVersion ?? 1, n: routine.version })}
              {both.length > 0 &&
                ` ${t("recur.form.draftBoth", { fields: both.map((label) => t(label)).join(", ") })}`}
            </Callout>
          ) : (
            routine?.draft != null && (
              <Callout tone="info">
                {t("recur.form.draftOver", { n: editVersion ?? routine.version })}
              </Callout>
            )
          )}
          <div className="work-form__row">
            <Field label={t("recur.form.name")} required>
              <Input
                value={name}
                maxLength={ROUTINE_NAME_MAX}
                autoFocus
                onChange={(changed) => setName(changed.target.value)}
              />
            </Field>
          </div>
          {legacyAgent !== null && targetKind !== "process" && (
            <p className="work-triggers__hint">
              {t("recur.form.legacyAgent", { agent: actors.name({ type: "agent", id: legacyAgent }) })}
            </p>
          )}
          <Field label={t("recur.form.instruction")} hint={t("recur.form.instructionHint")} required>
            <Textarea
              rows={4}
              value={prompt}
              maxLength={INSTRUCTION_MAX}
              onChange={(changed) => setPrompt(changed.target.value)}
            />
          </Field>
          <fieldset className="work-triggers">
            <legend className="work-subhead">{t("recur.form.triggers")}</legend>
            <p className="work-triggers__hint">{t("recur.form.triggersHint")}</p>
            <ul className="work-triggers__list">
              {rows.map((row) => (
                <li key={row.id} className="work-trigger">
                  <div className="work-trigger__head">
                    <Field label={t("recur.form.triggerKind")}>
                      <Select
                        value={row.kind}
                        onValueChange={(value) => {
                          const kind = KINDS.find((each) => each === value) ?? row.kind;
                          if (!taken(kind, row.id)) change(row.id, { ...draftOf(kind), id: row.id });
                        }}
                      >
                        {KINDS.filter((kind) => !taken(kind, row.id)).map((kind) => (
                          <SelectItem key={kind} value={kind}>
                            {t(`recur.form.trigger.${kind}`)}
                          </SelectItem>
                        ))}
                      </Select>
                    </Field>
                    {rows.length > 1 && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="work-trigger__remove"
                        icon={<X size={14} />}
                        onClick={() => setRows(rows.filter((each) => each.id !== row.id))}
                      >
                        {t("recur.form.removeTrigger")}
                      </Button>
                    )}
                  </div>
                  {row.kind === "schedule" && (
                    <>
                      <Field
                        label={t("recur.form.schedule")}
                        {...(scheduleHint(row) !== undefined && { hint: scheduleHint(row) })}
                        {...(scheduleWrong && { error: t("recur.form.scheduleWrong") })}
                      >
                        <Input
                          value={row.phrase}
                          maxLength={PHRASE_MAX}
                          onChange={(changed) => change(row.id, { phrase: changed.target.value })}
                        />
                      </Field>
                      {scheduleFailed && (
                        <Callout tone="danger" role="alert">
                          {t("recur.form.scheduleFailed")}{" "}
                          <Button size="sm" variant="ghost" onClick={() => void parsed.refetch()}>
                            {common("action.retry")}
                          </Button>
                        </Callout>
                      )}
                    </>
                  )}
                  {(row.kind === "event" || row.kind === "domain") && (
                    <EventFields row={row} actors={actors} onChange={(patch) => change(row.id, patch)} />
                  )}
                  {row.kind === "email" &&
                    (readable.length === 0 ? (
                      <p className="work-note">{t("recur.form.noMailbox")}</p>
                    ) : (
                      <>
                        <div className="work-form__row">
                          <Field label={t("recur.form.mailbox")}>
                            <Select
                              value={row.accountId}
                              onValueChange={(accountId) => change(row.id, { accountId })}
                            >
                              {readable.map((box) => (
                                <SelectItem key={box.accountId} value={box.accountId}>
                                  {box.accountId}
                                </SelectItem>
                              ))}
                            </Select>
                          </Field>
                          <Field label={t("recur.form.folder")}>
                            <Input
                              value={row.folder}
                              onChange={(changed) => change(row.id, { folder: changed.target.value })}
                            />
                          </Field>
                        </div>
                        <Field label={t("recur.form.from")} hint={t("recur.form.fromHint")}>
                          <Input
                            value={row.from}
                            onChange={(changed) => change(row.id, { from: changed.target.value })}
                          />
                        </Field>
                      </>
                    ))}
                </li>
              ))}
            </ul>
            {rows.length < TRIGGERS_MAX && (
              <Button
                size="sm"
                variant="ghost"
                icon={<Plus size={14} />}
                onClick={() => setRows([...rows, draftOf(freeKind)])}
              >
                {t("recur.form.addTrigger")}
              </Button>
            )}
          </fieldset>
          <div className="work-form__row">
            <Field label={t("recur.form.target")}>
              <Select
                value={targetKind}
                onValueChange={(value) =>
                  setTargetKind(value === "kept" ? "kept" : (TARGETS.find((each) => each === value) ?? "dm"))
                }
              >
                {keptTarget !== undefined && (
                  <SelectItem value="kept">{t(`recur.where.${keptTarget.kind}`)}</SelectItem>
                )}
                {TARGETS.map((each) => (
                  <SelectItem key={each} value={each}>
                    {each === "channel"
                      ? t("recur.form.channel")
                      : each === "process"
                        ? t("recur.form.process")
                        : each === "debate"
                          ? t("recur.where.debateSectors")
                          : t(`recur.where.${each}`)}
                  </SelectItem>
                ))}
              </Select>
            </Field>
            {targetKind === "channel" && (
              <Field label={t("recur.form.channel")}>
                <Select value={channelId} onValueChange={setChannelId}>
                  {channels.map((channel) => (
                    <SelectItem key={channel.id} value={channel.id}>
                      #{channel.name}
                    </SelectItem>
                  ))}
                </Select>
              </Field>
            )}
          </div>
          {targetKind === "debate" && (
            <fieldset className="work-triggers">
              <legend className="work-subhead">{t("recur.form.debateSectors")}</legend>
              <p className="work-triggers__hint">{t("recur.form.debateSectorsHint")}</p>
              {seatable.status === "loading" ? (
                <p className="work-triggers__hint" role="status">
                  {common("state.loading")}
                </p>
              ) : seatable.status === "failed" ? (
                <Callout
                  tone="danger"
                  actions={
                    <Button size="sm" onClick={seatable.retry}>
                      {common("action.retry")}
                    </Button>
                  }
                >
                  {t("recur.form.debateSectorsFailed")}
                </Callout>
              ) : seatable.list.length === 0 && debateSectors.length === 0 ? (
                <p className="work-triggers__hint">{t("recur.form.debateSectorsNone")}</p>
              ) : (
                [
                  ...seatable.list,
                  // A sector already at the table stays shown, even one this person can't seat (to take it off).
                  ...debateSectors
                    .filter((id) => !seatable.list.some((sector) => sector.id === id))
                    .map((id) => ({ id, name: seatable.name(id) ?? t("someone") })),
                ].map((sector) => {
                  const picked = debateSectors.includes(sector.id);
                  return (
                    <Checkbox
                      key={sector.id}
                      label={sector.name}
                      checked={picked}
                      disabled={!picked && debateSectors.length >= DEBATE_SECTORS_MAX}
                      onCheckedChange={(on) =>
                        setDebateSectors(
                          on === true
                            ? [...debateSectors.filter((id) => id !== sector.id), sector.id]
                            : debateSectors.filter((id) => id !== sector.id),
                        )
                      }
                    />
                  );
                })
              )}
              <Field label={t("recur.form.debateRounds")}>
                <Select
                  value={String(debateRounds)}
                  onValueChange={(value) => setDebateRounds(Number(value) || 1)}
                >
                  {[...new Set([...DEBATE_ROUNDS, debateRounds])]
                    .sort((a, b) => a - b)
                    .map((count) => (
                      <SelectItem key={count} value={String(count)}>
                        {String(count)}
                      </SelectItem>
                    ))}
                </Select>
              </Field>
            </fieldset>
          )}
          {targetKind === "process" && (
            <ProcessFields
              processes={processes}
              offered={offered}
              processId={processId}
              onProcess={setProcessId}
              mapping={mapping}
              onMapping={setMapping}
              moves={moves && routine !== undefined}
            />
          )}
          <details className="work-limits">
            <summary>{t("recur.form.limits")}</summary>
            <div className="work-form__row">
              {NUMBERS.map((each) => (
                <Field
                  key={each.key}
                  label={t(NUMBER_LABEL[each.key])}
                  {...(each.step !== 1 && { hint: t("recur.form.amountHint") })}
                  {...(limits[each.key] === undefined && {
                    error: t(each.step === 1 ? "recur.form.limitRange" : "recur.form.amountRange", {
                      min: each.min,
                      max: each.max,
                    }),
                  })}
                >
                  <Input
                    inputMode={each.step === 1 ? "numeric" : "decimal"}
                    value={limitText[each.key]}
                    onChange={(changed) => setLimitText({ ...limitText, [each.key]: changed.target.value })}
                  />
                </Field>
              ))}
              <Field label={t("recur.form.missed")}>
                <Select
                  value={policy.missed}
                  onValueChange={(value) =>
                    setPolicy({ ...policy, missed: value === "skip" ? "skip" : "once" })
                  }
                >
                  <SelectItem value="once">{t("recur.form.missed.once")}</SelectItem>
                  <SelectItem value="skip">{t("recur.form.missed.skip")}</SelectItem>
                </Select>
              </Field>
              <Field label={t("recur.form.overlap")}>
                <Select
                  value={policy.overlap}
                  onValueChange={(value) =>
                    setPolicy({ ...policy, overlap: value === "queue" ? "queue" : "skip" })
                  }
                >
                  <SelectItem value="skip">{t("recur.form.overlap.skip")}</SelectItem>
                  <SelectItem value="queue">{t("recur.form.overlap.queue")}</SelectItem>
                </Select>
              </Field>
            </div>
            <Field label={t("recur.form.alert")} hint={t("recur.form.alertHint")}>
              <Select
                value={policy.alert === "channel" && targetKind !== "channel" ? "dm" : policy.alert}
                onValueChange={(value) =>
                  setPolicy({
                    ...policy,
                    alert: value === "channel" ? "channel" : value === "off" ? "off" : "dm",
                  })
                }
              >
                <SelectItem value="dm">{t("recur.form.alert.dm")}</SelectItem>
                {targetKind === "channel" && (
                  <SelectItem value="channel">{t("recur.form.alert.channel")}</SelectItem>
                )}
                <SelectItem value="off">{t("recur.form.alert.off")}</SelectItem>
              </Select>
            </Field>
            <Checkbox
              label={t("recur.form.review")}
              hint={noTool ? t("recur.form.reviewNoTool") : t("recur.form.reviewHint")}
              checked={!noTool && policy.review}
              disabled={noTool}
              onCheckedChange={(checked) => setPolicy({ ...policy, review: checked === true })}
            />
          </details>
          {routine === undefined && (
            <Checkbox
              label={t("recur.form.startActive")}
              hint={t("recur.form.startActiveHint")}
              checked={active}
              onCheckedChange={(checked) => setActive(checked === true)}
            />
          )}
          {failure != null && (
            <Callout tone="danger" role="alert">
              {describe(failure)}
            </Callout>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}

function EventFields({
  row,
  actors,
  onChange,
}: {
  row: TriggerDraft;
  actors: Actors;
  onChange: (patch: Partial<TriggerDraft>) => void;
}) {
  const t = useMessages("work");
  const event = row.event.trim();
  const wrongType = row.custom && event !== "" && !EVENT_TYPE.test(event);
  // A filter the event can't meet isn't offered; one saved before on this same event stays shown, to be seen and cleared.
  const meets = filtersOf(row);
  const saved = row.saved?.kind === "event" && row.saved.event === event ? row.saved.filter : undefined;
  const authors = meets.authors || (saved?.authors !== undefined && row.authors.length > 0);
  const labels = meets.text || (saved?.labels !== undefined && row.labels !== "");
  const match = meets.text || (saved?.match !== undefined && row.match !== "");
  return (
    <>
      {row.kind === "domain" ? (
        <div className="work-form__row">
          <Field label={t("recur.form.domainEvent")} hint={t("recur.form.domainEventHint")}>
            <Select
              value={row.custom ? CUSTOM : row.event}
              onValueChange={(value) => {
                if (value === CUSTOM) {
                  onChange({ custom: true, event: "" });
                  return;
                }
                onChange({ custom: false, event: value, ...unmetFilters(value) });
              }}
            >
              {DOMAIN_EVENTS.map((each) => (
                <SelectItem key={each} value={each}>
                  {t(`recur.domain.${each}`)}
                </SelectItem>
              ))}
              <SelectItem value={CUSTOM}>{t("recur.form.domainCustom")}</SelectItem>
            </Select>
          </Field>
          {row.custom && (
            <Field
              label={t("recur.form.domainType")}
              hint={t("recur.form.domainTypeHint")}
              {...(wrongType && { error: t("recur.form.domainTypeWrong") })}
            >
              <Input
                value={row.event}
                maxLength={EVENT_TYPE_MAX}
                spellCheck={false}
                onChange={(changed) => onChange({ event: changed.target.value })}
              />
            </Field>
          )}
        </div>
      ) : (
        <Field label={t("recur.form.event")}>
          <Select value={row.event} onValueChange={(event) => onChange({ event })}>
            {ROUTINE_EVENTS.map((each) => (
              <SelectItem key={each} value={each}>
                {t(`recur.event.${each}`)}
              </SelectItem>
            ))}
          </Select>
        </Field>
      )}
      {(authors || labels) && (
        <div className="work-form__row">
          {authors && (
            <Field label={t("recur.form.filterAuthor")}>
              <Select
                value={row.authors.length === 0 ? ANYONE : row.authors.length > 1 ? SEVERAL : row.authors[0]}
                onValueChange={(value) => {
                  if (value !== SEVERAL) onChange({ authors: value === ANYONE ? [] : [value] });
                }}
              >
                <SelectItem value={ANYONE}>{t("recur.form.filterAnyone")}</SelectItem>
                {row.authors.length > 1 && (
                  <SelectItem value={SEVERAL}>
                    {row.authors.map((each) => actors.name(actorOf(each))).join(", ")}
                  </SelectItem>
                )}
                {[
                  ...actors.people.map((person) => ({ type: "person" as const, ...person })),
                  ...actors.agents.map((agent) => ({ type: "agent" as const, ...agent })),
                ].map((actor) => (
                  <SelectItem key={actorValue(actor)} value={actorValue(actor)}>
                    {actor.name}
                  </SelectItem>
                ))}
              </Select>
            </Field>
          )}
          {labels && (
            <Field label={t("recur.form.filterLabels")} hint={t("recur.form.filterLabelsHint")}>
              <Input
                value={row.labels}
                maxLength={FILTER_MAX * 4}
                onChange={(changed) => onChange({ labels: changed.target.value })}
              />
            </Field>
          )}
        </div>
      )}
      {match && (
        <Field label={t("recur.form.filterMatch")} hint={t("recur.form.filterMatchHint")}>
          <Input
            value={row.match}
            maxLength={FILTER_MAX}
            onChange={(changed) => onChange({ match: changed.target.value })}
          />
        </Field>
      )}
    </>
  );
}

/**
 * The process a routine starts, picked among the processes of the sectors this person leads (each with its
 * sector and whether it runs), and the run's input: each field read from a path in what fired the routine
 * (`event.subjectId`, the row of a Base's row event).
 */
function ProcessFields({
  processes,
  offered,
  processId,
  onProcess,
  mapping,
  onMapping,
  moves,
}: {
  processes: RoutineProcesses;
  /** The processes this person may have a routine start; undefined while it is being read. */
  offered: Process[] | undefined;
  processId: string;
  onProcess: (id: string) => void;
  mapping: MappingRow[];
  onMapping: (rows: MappingRow[]) => void;
  /** The process is another sector's than the routine's: publishing moves the routine there. */
  moves: boolean;
}) {
  const t = useMessages("work");
  const picked = processes.process(processId);
  const label = (process: Process) =>
    t("recur.form.processOption", {
      name: process.name,
      sector: processes.sectorName(process.sectorId) ?? t("recur.process.sectorHidden"),
      status: t(`recur.process.status.${process.status}`),
    });
  const fields = mapping.filter((row) => !blankRow(row)).map((row) => row.field.trim());
  const change = (id: number, patch: Partial<MappingRow>) =>
    onMapping(mapping.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  return (
    <fieldset className="work-process-target">
      <legend className="work-subhead">{t("recur.form.processTitle")}</legend>
      {processes.settled && offered !== undefined && offered.length === 0 && picked === undefined ? (
        <p className="work-note">{t("recur.form.noProcess")}</p>
      ) : (
        <Field
          label={t("recur.form.process")}
          {...(processId !== "" &&
            processes.settled &&
            picked === undefined && { error: t("recur.form.processGone") })}
        >
          <Select value={processId} onValueChange={onProcess} placeholder={t("recur.form.processPick")}>
            {processId !== "" && picked === undefined && (
              <SelectItem value={processId}>{t("recur.process.hidden")}</SelectItem>
            )}
            {picked !== undefined && !(offered ?? []).includes(picked) && (
              <SelectItem value={picked.id}>{label(picked)}</SelectItem>
            )}
            {(offered ?? []).map((process) => (
              <SelectItem key={process.id} value={process.id}>
                {label(process)}
              </SelectItem>
            ))}
          </Select>
        </Field>
      )}
      {picked !== undefined && picked.status !== "active" && (
        <Callout tone="warning">{t(`recur.form.processInactive.${picked.status}`)}</Callout>
      )}
      {moves && <Callout tone="info">{t("recur.form.processMoves")}</Callout>}
      <p className="work-triggers__hint">{t("recur.form.mappingHint")}</p>
      {mapping.length > 0 && (
        <ul className="work-mapping" aria-label={t("recur.form.mapping")}>
          {mapping.map((row) => {
            const field = row.field.trim();
            const path = row.path.trim();
            const blank = blankRow(row);
            const fieldError = blank
              ? undefined
              : !INPUT_FIELD.test(field)
                ? t("recur.form.mappingFieldWrong")
                : fields.filter((each) => each === field).length > 1
                  ? t("recur.form.mappingFieldTwice")
                  : undefined;
            return (
              <li key={row.id} className="work-mapping__row">
                <Field label={t("recur.form.mappingField")} {...(fieldError && { error: fieldError })}>
                  <Input
                    value={row.field}
                    maxLength={64}
                    spellCheck={false}
                    onChange={(changed) => change(row.id, { field: changed.target.value })}
                  />
                </Field>
                <Field
                  label={t("recur.form.mappingPath")}
                  {...(!blank && !validPath(path) && { error: t("recur.form.mappingPathWrong") })}
                >
                  <Input
                    value={row.path}
                    maxLength={400}
                    spellCheck={false}
                    placeholder="event.subjectId"
                    onChange={(changed) => change(row.id, { path: changed.target.value })}
                  />
                </Field>
                <Button
                  size="sm"
                  variant="ghost"
                  className="work-mapping__remove"
                  icon={<X size={14} />}
                  aria-label={t("recur.form.mappingRemove", { field: field || "…" })}
                  onClick={() => onMapping(mapping.filter((each) => each.id !== row.id))}
                />
              </li>
            );
          })}
        </ul>
      )}
      {mapping.length < MAPPING_MAX && (
        <Button
          size="sm"
          variant="ghost"
          icon={<Plus size={14} />}
          onClick={() => onMapping([...mapping, { id: nextDraftId++, field: "", path: "" }])}
        >
          {t("recur.form.mappingAdd")}
        </Button>
      )}
    </fieldset>
  );
}

/** `person:id` / `agent:id`, as the filter saves an author. */
function actorOf(value: string): ActorRef {
  const [type, id = ""] = value.split(":");
  return { type: type === "agent" ? "agent" : "person", id };
}
