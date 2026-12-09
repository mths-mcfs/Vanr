// The parts of an assignment's page. Each loads its own data, with its own loading and failed states, so one
// that fails leaves the rest usable: what waits on people (as cards), the steps with a retry for one that
// stalled or didn't pass the check, and the sub-views: the trail (read up to its end once seen, older events on
// request), the people on it and their requests, the files the agent wrote, and how it runs (what it used, its
// limits, command approval, resuming jobs and the commands always allowed).
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Assignment, AssignmentEventKind, CommandPolicy, ParticipantRole } from "@vanr/contract";
import { Button, Field, Group, GroupActions, Input, Row, Select, SelectItem, SwitchRow } from "@vanr/ui";
import { useEffect, useState } from "react";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useRelativeTime } from "../../../i18n/relative-time.tsx";
import { useInvalidateOn } from "../../../realtime/react.tsx";
import {
  type CardRights,
  CommandCard,
  DecisionCard,
  ReviewCard,
  SubmissionCard,
} from "../cards/AssignmentCards.tsx";
import { type Actors, useMyId, useOutcome, useSeesUsage } from "../issues/shared.tsx";
import { decimalMark, formatLimit, type Limit, readLimit } from "../limits.ts";
import { PartError, PartLoading } from "../parts.tsx";
import { assignmentKeys, useActorName, useStepValue } from "./shared.tsx";
import { askOlder, EMPTY_TRAIL, type TrailState, withLatest, withOlder } from "./trail.ts";

type Part = { workspaceId: string; assignment: Assignment };
const TRAIL_PAGE = 50;

/** The steps of the plan as rows: what each is, what it came to, where it stands. */
export function Steps({ workspaceId, assignment }: Part) {
  const t = useMessages("work");
  const outcome = useOutcome();
  const step = useStepValue();
  const plan = useApiQuery("getAssignmentPlan", { workspaceId, assignmentId: assignment.id });
  const retry = useApiMutation("retryAssignmentItem", {
    invalidates: () => assignmentKeys(workspaceId, assignment.id),
    onError: (error) => outcome.failed(error),
    onSuccess: () => outcome.done(t("asg.plan.retried")),
  });
  const label = t("asg.section.steps");
  if (plan.isPending) return <PartLoading />;
  if (plan.isError && plan.data === undefined) {
    return <PartError title={t("asg.plan.failed")} error={plan.error} onRetry={() => void plan.refetch()} />;
  }
  const items = (plan.data.current?.items ?? []).filter((item) => item.status !== "dropped");
  if (items.length === 0) {
    return (
      <section aria-label={label}>
        <h2 className="vr-group-label">{label}</h2>
        <p className="work-asg__aside">{t("asg.plan.empty")}</p>
      </section>
    );
  }
  return (
    <Group list label={label}>
      {items.map((item) => {
        const retryable = assignment.actionable && (item.stallReason !== null || item.passes === false);
        return (
          <Row
            key={item.id}
            title={item.title}
            {...((item.summary ?? item.criteria) !== "" && { detail: item.summary ?? item.criteria })}
            {...step(item)}
            {...(retryable && {
              trailing: (
                <Button
                  size="sm"
                  variant="quiet"
                  loading={retry.isPending && retry.variables?.itemId === item.id}
                  disabled={retry.isPending}
                  onClick={() => retry.mutate({ workspaceId, assignmentId: assignment.id, itemId: item.id })}
                >
                  {t("asg.plan.retry")}
                </Button>
              ),
            })}
          />
        );
      })}
    </Group>
  );
}

const KNOWN_EVENTS = [
  "started",
  "paused",
  "resumed",
  "closed",
  "plan_edited",
  "item_started",
  "item_done",
  "item_stuck",
  "item_retry",
  "decision_asked",
  "decision_taken",
  "delivered",
  "validation_passed",
  "validation_failed",
  "job_done",
  "proof_added",
] as const satisfies readonly AssignmentEventKind[];

/** The trail, newest first: who did what and when; the events the person hadn't seen stand out. */
export function Trail({ workspaceId, assignment, actors }: Part & { actors: Actors }) {
  const t = useMessages("work");
  const ago = useRelativeTime();
  const who = useActorName(actors);
  const [trail, setTrail] = useState<TrailState>(EMPTY_TRAIL);
  const before = trail.before;
  const latest = useApiQuery("listAssignmentEvents", {
    workspaceId,
    assignmentId: assignment.id,
    query: { limit: TRAIL_PAGE },
  });
  const page = useApiQuery(
    "listAssignmentEvents",
    {
      workspaceId,
      assignmentId: assignment.id,
      query: { limit: TRAIL_PAGE, ...(before !== undefined && { before }) },
    },
    { enabled: before !== undefined },
  );
  const seen = useApiMutation("markAssignmentSeen", {
    invalidates: () => [{ method: "getAssignment", args: { workspaceId, assignmentId: assignment.id } }],
  });
  const lastSeq = latest.data?.lastSeq;
  const seenSeq = latest.data?.seenSeq;
  const markSeen = seen.mutate;
  // Opening the trail reads it up to its end.
  useEffect(() => {
    if (lastSeq === undefined || seenSeq === undefined || lastSeq <= seenSeq) return;
    markSeen({ workspaceId, assignmentId: assignment.id, body: { seq: lastSeq } });
  }, [lastSeq, seenSeq, workspaceId, assignment.id, markSeen]);
  const newest = latest.data?.events;
  useEffect(() => {
    if (newest !== undefined) setTrail((current) => withLatest(current, newest, TRAIL_PAGE));
  }, [newest]);
  const older = page.data?.events;
  useEffect(() => {
    if (older !== undefined && before !== undefined)
      setTrail((current) => withOlder(current, older, before, TRAIL_PAGE));
  }, [older, before]);

  const label = t("asg.view.trail");
  if (latest.isPending) return <PartLoading />;
  if (latest.isError && latest.data === undefined) {
    return (
      <PartError title={t("asg.trail.failed")} error={latest.error} onRetry={() => void latest.refetch()} />
    );
  }
  // Before the first page is taken in, it shows as it came.
  const taken = trail.events.length > 0;
  const events = taken ? trail.events : latest.data.events;
  if (events.length === 0) return <p className="work-asg__aside">{t("asg.trail.empty")}</p>;
  const more = taken ? !trail.complete : latest.data.events.length >= TRAIL_PAGE;
  const what = (kind: AssignmentEventKind) => {
    const known = KNOWN_EVENTS.find((each) => each === kind);
    return known === undefined ? t("asg.ev.other") : t(`asg.ev.${known}`);
  };
  return (
    <>
      <Group list label={label}>
        {events.map((event) => (
          <Row
            key={event.seq}
            kind="property"
            title={t("event.asg", { who: who(event.actor), what: what(event.kind) })}
            value={
              <time dateTime={event.at}>
                {event.seq > (seenSeq ?? 0) ? t("asg.trail.isNew", { when: ago(event.at) }) : ago(event.at)}
              </time>
            }
            valueTone={event.seq > (seenSeq ?? 0) ? "strong" : "muted"}
          />
        ))}
      </Group>
      {page.isError && page.data === undefined ? (
        <PartError title={t("asg.trail.failed")} error={page.error} onRetry={() => void page.refetch()} />
      ) : (
        more && (
          <div className="work-asg__after">
            <Button variant="quiet" loading={page.isFetching} onClick={() => setTrail(askOlder)}>
              {t("asg.trail.older")}
            </Button>
          </div>
        )
      )}
    </>
  );
}

/**
 * What the assignment asked of people: its decisions, results, reviews and commands, each a card (a group
 * while it waits, one quiet line once answered). Nothing at all, and the section isn't there.
 */
export function Waiting({ workspaceId, assignment, rights }: Part & { rights: CardRights }) {
  const t = useMessages("work");
  const outcome = useOutcome();
  const args = { workspaceId, assignmentId: assignment.id };
  const decisions = useApiQuery("listAssignmentDecisions", args);
  const reviews = useApiQuery("listAssignmentReviews", args);
  const submissions = useApiQuery("listAssignmentSubmissions", args);
  const commands = useApiQuery("listAssignmentCommands", args);
  const approve = useApiMutation("approveAssignmentDecisionProvisional", {
    invalidates: () => assignmentKeys(workspaceId, assignment.id),
    onError: (error) => outcome.failed(error),
  });
  const parts = [decisions, reviews, submissions, commands];
  if (parts.some((part) => part.isPending)) return <PartLoading />;
  const failed = parts.find((part) => part.isError && part.data === undefined);
  if (failed !== undefined) {
    return (
      <PartError title={t("asg.waiting.failed")} error={failed.error} onRetry={() => void failed.refetch()} />
    );
  }
  const base = { workspaceId, assignmentId: assignment.id, rights };
  const cards = [
    ...(decisions.data ?? []).map((decision) => (
      <DecisionCard key={decision.id} decision={decision} {...base} />
    )),
    ...(submissions.data ?? []).map((submission) => (
      <SubmissionCard key={submission.id} submission={submission} {...base} />
    )),
    ...(reviews.data ?? []).map((review) => <ReviewCard key={review.id} review={review} {...base} />),
    ...(commands.data?.commands ?? []).map((command) => (
      <CommandCard key={command.id} command={command} {...base} />
    )),
  ];
  if (cards.length === 0) return null;
  const label = t("asg.section.asks");
  return (
    <section className="work-asg__asks" aria-label={label}>
      <h2 className="vr-group-label">{label}</h2>
      {assignment.pending.provisional > 0 && rights.act && (
        <div className="work-asg__lead-action">
          <Button size="sm" variant="quiet" loading={approve.isPending} onClick={() => approve.mutate(args)}>
            {t("card.decision.approveAll")}
          </Button>
        </div>
      )}
      {cards}
    </section>
  );
}

const ROLES = ["decide", "comment"] as const satisfies readonly ParticipantRole[];

/** Who owns it, who takes part and how, the requests to take part, and asking to take part. */
export function People({ workspaceId, assignment }: Part) {
  const t = useMessages("work");
  const outcome = useOutcome();
  const me = useMyId();
  const args = { workspaceId, assignmentId: assignment.id };
  // Requests are listed to who manages (the owner or an admin), as the server lists and answers them.
  const answers = assignment.manageable;
  const people = useApiQuery("listAssignmentParticipants", args, { refetchOnWindowFocus: true });
  const requests = useApiQuery("listAssignmentJoinRequests", args, {
    enabled: answers,
    refetchOnWindowFocus: true,
  });
  // A change on the assignment (someone joined, left or asked) reaches this view as it happens.
  useInvalidateOn("assignment.updated", { method: "listAssignmentParticipants", args });
  useInvalidateOn("assignment.updated", { method: "listAssignmentJoinRequests", args });
  const refresh = {
    invalidates: () => assignmentKeys(workspaceId, assignment.id),
    onError: (error: unknown) => outcome.failed(error),
  };
  const role = useApiMutation("updateAssignmentParticipant", {
    ...refresh,
    onSuccess: () => outcome.done(t("asg.people.changed")),
  });
  const remove = useApiMutation("deleteAssignmentParticipant", refresh);
  const ask = useApiMutation("createAssignmentJoinRequest", {
    ...refresh,
    onSuccess: () => outcome.done(t("asg.people.asked")),
  });
  const answer = useApiMutation("runActionOnAssignmentJoinRequest", refresh);
  if (people.isPending) return <PartLoading />;
  if (people.isError && people.data === undefined) {
    return (
      <PartError title={t("asg.people.failed")} error={people.error} onRetry={() => void people.refetch()} />
    );
  }
  const pending = (requests.data ?? []).filter((request) => request.status === "pending");
  const requestsFailed = answers && requests.isError && requests.data === undefined;
  const asks = assignment.role === "view";
  return (
    <>
      <Group list label={t("asg.view.people")}>
        <Row kind="property" title={people.data.owner.name} value={t("asg.people.ownerRole")} />
        {people.data.participants.map((person) => (
          <Row
            key={person.userId}
            kind="property"
            title={person.name}
            value={
              assignment.manageable ? (
                <Select
                  aria-label={t("asg.people.role", { name: person.name })}
                  value={person.role}
                  onValueChange={(value) => {
                    const next = ROLES.find((each) => each === value);
                    if (next !== undefined)
                      role.mutate({ ...args, participantId: person.userId, body: { role: next } });
                  }}
                >
                  {ROLES.map((each) => (
                    <SelectItem key={each} value={each}>
                      {t(`asg.role.${each}`)}
                    </SelectItem>
                  ))}
                </Select>
              ) : (
                t(`asg.role.${person.role}`)
              )
            }
            {...((assignment.manageable || person.userId === me) && {
              trailing: (
                <Button
                  size="sm"
                  variant="quiet"
                  disabled={remove.isPending}
                  onClick={() => remove.mutate({ ...args, participantId: person.userId })}
                >
                  {person.userId === me
                    ? t("asg.people.leave")
                    : t("asg.people.remove", { name: person.name })}
                </Button>
              ),
            })}
          />
        ))}
      </Group>
      {asks && (
        <div className="work-asg__after">
          {assignment.pendingJoin ? (
            <p className="work-asg__aside">{t("asg.people.asked")}</p>
          ) : (
            <Button variant="primary" loading={ask.isPending} onClick={() => ask.mutate(args)}>
              {t("asg.people.ask")}
            </Button>
          )}
        </div>
      )}
      {requestsFailed && (
        <PartError
          title={t("asg.people.requestsFailed")}
          error={requests.error}
          onRetry={() => void requests.refetch()}
        />
      )}
      {pending.length > 0 && (
        <Group list label={t("asg.people.requests")}>
          {pending.map((request) => (
            <Row
              key={request.userId}
              kind="property"
              title={request.name}
              trailing={
                <span className="work-asg__buttons">
                  <Button
                    size="sm"
                    variant="quiet"
                    disabled={answer.isPending}
                    onClick={() =>
                      answer.mutate({ ...args, joinRequestId: request.userId, action: "decline", body: {} })
                    }
                  >
                    {t("asg.people.decline", { name: request.name })}
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={answer.isPending}
                    onClick={() =>
                      answer.mutate({
                        ...args,
                        joinRequestId: request.userId,
                        action: "accept",
                        body: { role: "comment" },
                      })
                    }
                  >
                    {t("asg.people.accept", { name: request.name })}
                  </Button>
                </span>
              }
            />
          ))}
        </Group>
      )}
    </>
  );
}

/** The files the agent wrote, each opened in place. */
export function Files({ workspaceId, assignment }: Part) {
  const t = useMessages("work");
  const files = useApiQuery("listAssignmentFiles", { workspaceId, assignmentId: assignment.id });
  if (files.isPending) return <PartLoading />;
  if (files.isError && files.data === undefined) {
    return (
      <PartError title={t("asg.files.failed")} error={files.error} onRetry={() => void files.refetch()} />
    );
  }
  const all = [
    ...files.data.files.map((file) => ({ name: file.name, text: file.content })),
    ...files.data.editedOnRunner.map((file) => ({ name: file.name, text: file.diff })),
  ];
  if (all.length === 0) return <p className="work-asg__aside">{t("asg.files.empty")}</p>;
  return (
    <Group label={t("asg.view.files")}>
      {all.map((file) => (
        <details key={file.name} className="work-asg__file">
          <summary className="work-asg__file-name">{file.name}</summary>
          <pre className="work-code">{file.text}</pre>
        </details>
      ))}
    </Group>
  );
}

/** What the assignment used so far, against its limits; money only for who may view usage. */
export function Summary({ workspaceId, assignment }: Part) {
  const t = useMessages("work");
  const { locale } = useLocale();
  const seesUsage = useSeesUsage(workspaceId);
  const usd = new Intl.NumberFormat(locale, { style: "currency", currency: "USD" });
  const { usage, limits } = assignment;
  // The server may send no amount (null) to whoever may not view usage, so the amount is read as one that
  // can be missing, whichever the contract says today.
  const amount: number | null = usage.dollars;
  const spent = seesUsage ? amount : null;
  const meter = (used: string, limit: string | null) =>
    limit === null ? (
      used
    ) : (
      <>
        {used} <small>{t("asg.summary.of", { limit })}</small>
      </>
    );
  return (
    <Group list label={t("asg.summary.usage")}>
      {spent !== null && (
        <Row
          kind="property"
          title={t("asg.summary.usd")}
          value={meter(usd.format(spent), limits.dollars === null ? null : usd.format(limits.dollars))}
        />
      )}
      <Row
        kind="property"
        title={t("asg.summary.steps")}
        value={meter(String(usage.steps), limits.steps === null ? null : String(limits.steps))}
      />
      <Row
        kind="property"
        title={t("asg.summary.minutes")}
        value={meter(
          String(Math.round(usage.minutes)),
          limits.minutes === null ? null : String(limits.minutes),
        )}
      />
    </Group>
  );
}

const POLICIES = ["when_safe", "always", "never"] as const satisfies readonly CommandPolicy[];
const LIMITS = ["dollars", "steps", "minutes"] as const;
// The server takes 0 to a million of each; dollars with cents, the others whole.
const BOUNDS: Record<(typeof LIMITS)[number], Limit> = {
  dollars: { min: 0, max: 1_000_000, step: "any" },
  steps: { min: 0, max: 1_000_000, step: 1 },
  minutes: { min: 0, max: 1_000_000, step: 1 },
};

type LimitValues = Record<(typeof LIMITS)[number], string>;

/**
 * What the person typed in the limit fields and not saved yet, with the language they typed it in. The panel
 * keeps it, so it survives going to another sub-view (the map) and back.
 */
export type LimitsDraft = { locale: string; values: LimitValues };

/** How the assignment runs: what it used, command approval on the runner, its limits, and resuming jobs. */
export function Settings({
  draft,
  onDraft,
  ...part
}: Part & { draft: LimitsDraft | null; onDraft: (draft: LimitsDraft) => void }) {
  // A change of language starts the fields again, so an amount is written with that language's mark.
  const { locale } = useLocale();
  return (
    <SettingsForm
      key={locale}
      {...part}
      typed={draft?.locale === locale ? draft.values : null}
      onType={(values) => onDraft({ locale, values })}
    />
  );
}

function SettingsForm({
  workspaceId,
  assignment,
  typed,
  onType,
}: Part & { typed: LimitValues | null; onType: (values: LimitValues) => void }) {
  const t = useMessages("work");
  const mark = decimalMark(useLocale().locale);
  const outcome = useOutcome();
  const args = { workspaceId, assignmentId: assignment.id };
  const settings = useApiQuery("getAssignmentSettings", args, { enabled: assignment.manageable });
  const refresh = {
    invalidates: () => [
      ...assignmentKeys(workspaceId, assignment.id),
      { method: "getAssignmentSettings" as const, args },
    ],
    onError: (error: unknown) => outcome.failed(error),
    onSuccess: () => outcome.done(t("asg.people.changed")),
  };
  const policy = useApiMutation("setAssignmentCommandApproval", refresh);
  const update = useApiMutation("updateAssignment", refresh);
  const dropRule = useApiMutation("deleteAssignmentCommandRule", refresh);
  // Until the person types, the fields show the limits as saved.
  const limits = typed ?? {
    dollars: assignment.limits.dollars === null ? "" : formatLimit(assignment.limits.dollars, mark),
    steps: assignment.limits.steps === null ? "" : String(assignment.limits.steps),
    minutes: assignment.limits.minutes === null ? "" : String(assignment.limits.minutes),
  };
  const setLimits = onType;
  const used = <Summary workspaceId={workspaceId} assignment={assignment} />;
  if (!assignment.manageable)
    return (
      <>
        {used}
        <p className="work-asg__aside">{t("asg.settings.owner")}</p>
      </>
    );
  // Empty is no limit; anything else has to read as the limit it is.
  const parsed = (key: (typeof LIMITS)[number]) =>
    limits[key].trim() === "" ? null : readLimit(limits[key], BOUNDS[key], mark);
  const valid = LIMITS.every((key) => parsed(key) !== undefined);
  const rules = settings.data?.rules ?? [];
  return (
    <>
      {used}
      <Group label={t("asg.settings.how")}>
        <Row
          kind="property"
          title={t("asg.form.policy")}
          value={
            <Select
              aria-label={t("asg.form.policy")}
              value={assignment.commandPolicy}
              onValueChange={(value) => {
                const next = POLICIES.find((each) => each === value);
                if (next !== undefined) policy.mutate({ ...args, body: { commandPolicy: next } });
              }}
            >
              {POLICIES.map((each) => (
                <SelectItem key={each} value={each}>
                  {t(`asg.form.policy.${each}`)}
                </SelectItem>
              ))}
            </Select>
          }
        />
        <SwitchRow
          title={t("asg.settings.resumeJobs")}
          checked={assignment.resumeJobs}
          disabled={update.isPending}
          onCheckedChange={(resumeJobs) => update.mutate({ ...args, body: { resumeJobs } })}
        />
      </Group>
      <form
        aria-label={t("asg.settings.limits")}
        onSubmit={(event) => {
          event.preventDefault();
          if (!valid) return;
          update.mutate({
            ...args,
            body: {
              limits: {
                dollars: parsed("dollars") ?? null,
                steps: parsed("steps") ?? null,
                minutes: parsed("minutes") ?? null,
              },
            },
          });
        }}
      >
        <Group label={t("asg.settings.limits")}>
          <div className="work-asg__fields">
            {LIMITS.map((key) => (
              <Field
                key={key}
                label={t(`asg.settings.${key}`)}
                hint={t(key === "dollars" ? "asg.settings.dollarsHint" : "asg.settings.noLimit")}
                {...(parsed(key) === undefined && {
                  error: t(key === "dollars" ? "recur.form.amountRange" : "recur.form.limitRange", {
                    min: BOUNDS[key].min,
                    max: BOUNDS[key].max,
                  }),
                })}
              >
                <Input
                  inputMode={key === "dollars" ? "decimal" : "numeric"}
                  value={limits[key]}
                  onChange={(event) => setLimits({ ...limits, [key]: event.target.value })}
                />
              </Field>
            ))}
          </div>
          <GroupActions>
            <Button type="submit" variant="primary" disabled={!valid} loading={update.isPending}>
              {t("asg.settings.saveLimits")}
            </Button>
          </GroupActions>
        </Group>
      </form>
      {settings.isError && settings.data === undefined ? (
        <PartError
          title={t("asg.settings.failed")}
          error={settings.error}
          onRetry={() => void settings.refetch()}
        />
      ) : (
        rules.length > 0 && (
          <Group list label={t("asg.settings.rules")}>
            {rules.map((rule) => (
              <Row
                key={rule.id}
                kind="property"
                title={<code className="work-code work-asg__code">{rule.rule}</code>}
                trailing={
                  <Button
                    size="sm"
                    variant="quiet"
                    disabled={dropRule.isPending}
                    onClick={() => dropRule.mutate({ ...args, commandRuleId: rule.id })}
                  >
                    {t("asg.settings.dropRule")}
                  </Button>
                }
              />
            ))}
          </Group>
        )
      )}
    </>
  );
}
