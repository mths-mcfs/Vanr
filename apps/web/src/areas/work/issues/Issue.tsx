// One issue: its description and acceptance criteria (with their evidence and check), its parent,
// sub-issues and blockers, the agent's session, what happened on it and the comments; beside them its
// column, its assignee (a person), the agent it is delegated to with the limit, the triage, priority, due
// date, typed fields and the cap per session. The same detail opens in the board's peek. A number that
// isn't one, or an issue the person can't see, reads as an issue that isn't here.
import { isApiError } from "@vanr/client";
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Issue, IssueActivity, IssueColumn, IssuePatch, IssuePriority } from "@vanr/contract";
import { Button, EmptyState, Field, Input, Select, SelectItem, Textarea } from "@vanr/ui";
import { ArrowLeft, X } from "lucide-react";
import { useState } from "react";
import { AppLink, useRouteParams } from "../../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useRelativeTime } from "../../../i18n/relative-time.tsx";
import { useDraft } from "../../../session/react.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { RichText, safeHref } from "../RichText.tsx";
import { TriagePanel } from "./Ai.tsx";
import { Criteria } from "./Criteria.tsx";
import { Delegate, SessionCap, SessionPanel, useReason } from "./Delegation.tsx";
import { IssueFields } from "./Fields.tsx";
import { Relations } from "./Relations.tsx";
import {
  type Actors,
  COMMENT_MAX,
  ISSUES_REFRESH_MS,
  NOBODY,
  PRIORITIES,
  STAGES,
  StageDot,
  useActors,
  useColumnName,
  useOutcome,
} from "./shared.tsx";

const NUMBER = /^[1-9][0-9]{0,9}$/;

export function IssueScreen() {
  const { workspaceId, issueSeq } = useRouteParams("issue");
  return <IssueView key={`${workspaceId}/${issueSeq}`} workspaceId={workspaceId} issueSeq={issueSeq} />;
}

function Missing({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("work");
  const shell = useMessages("shell");
  return (
    <div className="page">
      <h1 className="page__title">{shell("route.issue")}</h1>
      <EmptyState
        className="page__narrow"
        title={t("issue.missing.title")}
        description={t("issue.missing.body")}
        action={
          <AppLink className="app-link" route="issues" params={{ workspaceId }}>
            {t("issue.back")}
          </AppLink>
        }
      />
    </div>
  );
}

function IssueView({ workspaceId, issueSeq }: { workspaceId: string; issueSeq: string }) {
  const t = useMessages("work");
  const valid = NUMBER.test(issueSeq);
  const issue = useApiQuery(
    "getIssueBySeq",
    { workspaceId, issueSeq },
    { enabled: valid, refetchInterval: ISSUES_REFRESH_MS },
  );
  const shell = useMessages("shell");
  useDocumentTitle(
    issue.data === undefined ? shell("route.issue") : `#${issue.data.number} ${issue.data.title}`,
  );
  if (!valid) return <Missing workspaceId={workspaceId} />;
  if (issue.isPending) return <ScreenLoading />;
  // A 404 on a later read (the issue went, or its channel was left) wins over what was read before.
  if (issue.isError && isApiError(issue.error) && issue.error.status === 404)
    return <Missing workspaceId={workspaceId} />;
  if (issue.isError && issue.data === undefined) {
    return (
      <ScreenError
        title={t("issue.failed")}
        error={issue.error}
        onRetry={() => void issue.refetch()}
        namespace="work"
      />
    );
  }
  return <IssuePage workspaceId={workspaceId} issue={issue.data} />;
}

function IssuePage({ workspaceId, issue }: { workspaceId: string; issue: Issue }) {
  const t = useMessages("work");
  return (
    <div className="page page--wide work work-issue">
      <AppLink className="app-link work-issue__back" route="issues" params={{ workspaceId }}>
        <ArrowLeft size={14} aria-hidden="true" />
        {t("issue.back")}
      </AppLink>
      <IssueDetail workspaceId={workspaceId} issue={issue} />
    </div>
  );
}

/** An issue as a whole, on its page and in the board's peek (one column there, with "open" and "close"). */
export function IssueDetail({
  workspaceId,
  issue,
  peek,
  onClose,
}: {
  workspaceId: string;
  issue: Issue;
  peek?: boolean;
  onClose?: () => void;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const actors = useActors(workspaceId);
  const columns = useApiQuery("listIssueColumns", { workspaceId });
  const fields = useApiQuery("listIssueFields", { workspaceId });
  const outcome = useOutcome();
  const refreshes = () => [
    { method: "getIssueBySeq" as const, args: { workspaceId, issueSeq: String(issue.number) } },
    { method: "getIssueActivity" as const, args: { workspaceId, issueId: issue.id } },
    { method: "listIssueSessions" as const, args: { workspaceId, issueId: issue.id } },
    { method: "listIssues" as const, args: { workspaceId } },
  ];
  const update = useApiMutation("updateIssue", {
    invalidates: refreshes,
    onError: (error) => outcome.failed(error),
  });
  const patch = (body: IssuePatch) =>
    update.mutate(
      { workspaceId, issueId: issue.id, body },
      { onSuccess: () => outcome.done(t("issue.saved")) },
    );
  const column = columns.data?.find((each) => each.id === issue.columnId);
  const columnName = useColumnName();
  const Heading = peek ? "h2" : "h1";

  return (
    <div className={peek ? "work-detail work-detail--peek" : "work-detail"}>
      <header className="work-issue__head">
        <Heading className="page__title">
          <span className="work-issue__number">#{issue.number}</span> {issue.title}
        </Heading>
        <p className="work-issue__state">
          <StageDot stage={issue.status} />
          {column === undefined ? t(`stage.${issue.status}`) : columnName(column)}
          <span className="page__muted">{t("issue.createdBy", { name: actors.name(issue.createdBy) })}</span>
          {peek && (
            <span className="work-detail__actions">
              <AppLink
                className="app-link"
                route="issue"
                params={{ workspaceId, issueSeq: String(issue.number) }}
              >
                {t("peek.open")}
              </AppLink>
              <Button
                size="sm"
                variant="ghost"
                icon={<X size={14} />}
                aria-label={common("action.close")}
                onClick={onClose}
              />
            </span>
          )}
        </p>
      </header>
      <div className="work-issue__layout">
        <div className="work-issue__main">
          {issue.description.trim() === "" ? (
            <p className="page__muted">{t("issue.noDescription")}</p>
          ) : (
            <RichText text={issue.description} />
          )}
          <Criteria workspaceId={workspaceId} issue={issue} actors={actors} />
          <Relations workspaceId={workspaceId} issue={issue} columns={columns.data ?? []} actors={actors} />
          <SessionPanel workspaceId={workspaceId} issue={issue} actors={actors} />
          <Activity workspaceId={workspaceId} issue={issue} actors={actors} />
        </div>
        <aside className="work-issue__side" aria-label={t("issue.details")}>
          {columns.isError && columns.data === undefined ? (
            <PartError
              title={t("issue.columnsFailed")}
              error={columns.error}
              onRetry={() => void columns.refetch()}
            />
          ) : (
            <Field label={t("issue.column")}>
              <Select
                value={issue.columnId}
                disabled={columns.data === undefined}
                onValueChange={(columnId) => patch({ columnId })}
              >
                {(columns.data ?? []).map((each: IssueColumn) => (
                  <SelectItem key={each.id} value={each.id}>
                    {columnName(each)}
                  </SelectItem>
                ))}
              </Select>
            </Field>
          )}
          <Field label={t("issue.assignee")} hint={t("issue.assigneeHint")}>
            <Select
              value={issue.assignee === null ? NOBODY : issue.assignee.id}
              onValueChange={(value) =>
                patch({ assignee: value === NOBODY ? null : { type: "person", id: value } })
              }
            >
              <SelectItem value={NOBODY}>{t("nobody")}</SelectItem>
              {issue.assignee !== null &&
                !actors.people.some((person) => person.id === issue.assignee?.id) && (
                  <SelectItem value={issue.assignee.id}>{actors.name(issue.assignee)}</SelectItem>
                )}
              {actors.people.map((person) => (
                <SelectItem key={person.id} value={person.id}>
                  {`${person.name} (@${person.handle})`}
                </SelectItem>
              ))}
            </Select>
          </Field>
          <Delegate
            workspaceId={workspaceId}
            issue={issue}
            actors={actors}
            busy={update.isPending}
            onPatch={patch}
          />
          <Work issue={issue} actors={actors} />
          <TriagePanel
            workspaceId={workspaceId}
            issue={issue}
            actors={actors}
            columns={columns.data ?? []}
            busy={update.isPending}
            onPatch={patch}
          />
          <Field label={t("issue.priority")}>
            <Select
              value={issue.priority}
              onValueChange={(value) => {
                const priority: IssuePriority | undefined = PRIORITIES.find((level) => level === value);
                if (priority !== undefined) patch({ priority });
              }}
            >
              {PRIORITIES.map((level) => (
                <SelectItem key={level} value={level}>
                  {t(`priority.${level}`)}
                </SelectItem>
              ))}
            </Select>
          </Field>
          <DueDate key={issue.dueDate ?? ""} saved={issue.dueDate} onSave={(dueDate) => patch({ dueDate })} />
          <IssueFields
            workspaceId={workspaceId}
            issue={issue}
            fields={fields.data ?? []}
            actors={actors}
            busy={update.isPending}
            onPatch={patch}
          />
          <SessionCap
            key={issue.sessionCapUsd ?? "none"}
            value={issue.sessionCapUsd}
            busy={update.isPending}
            onSave={(sessionCapUsd) => patch({ sessionCapUsd })}
          />
          <Links workspaceId={workspaceId} issue={issue} />
        </aside>
      </div>
    </div>
  );
}

/** The due date, saved when the field is left: a date typed part by part isn't saved half done. */
function DueDate({ saved, onSave }: { saved: string | null; onSave: (date: string | null) => void }) {
  const t = useMessages("work");
  const [value, setValue] = useState(saved ?? "");
  return (
    <Field label={t("issue.due")}>
      <Input
        type="date"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        onBlur={() => {
          const next = value === "" ? null : value;
          if (next !== saved) onSave(next);
        }}
      />
    </Field>
  );
}

function Work({ issue, actors }: { issue: Issue; actors: Actors }) {
  const t = useMessages("work");
  const reason = useReason();
  const work = issue.work;
  if (work === null || work.state === "idle") return null;
  const name = issue.delegate === null ? t("someone") : actors.name(issue.delegate);
  if (work.state === "working") {
    return (
      <p className="work-issue__work is-working" role="status">
        {t("issue.work.working", { name })}
      </p>
    );
  }
  return (
    <p className="work-issue__work is-blocked" role="status">
      {t("issue.work.blocked", { name, reason: reason(work.reason) })}
    </p>
  );
}

function Links({ workspaceId, issue }: { workspaceId: string; issue: Issue }) {
  const t = useMessages("work");
  return (
    <>
      {issue.pullRequests.length > 0 && (
        <section className="work-issue__links" aria-label={t("issue.pullRequests")}>
          <h2 className="page__heading">{t("issue.pullRequests")}</h2>
          <ul>
            {issue.pullRequests.map((address) => {
              const href = safeHref(address);
              return (
                <li key={address}>
                  {href === undefined ? (
                    <span>{address}</span>
                  ) : (
                    <a className="app-link" href={href} target="_blank" rel="noopener noreferrer">
                      {address}
                    </a>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {issue.debates.length > 0 && (
        <section className="work-issue__links" aria-label={t("issue.debates")}>
          <h2 className="page__heading">{t("issue.debates")}</h2>
          <ul>
            {issue.debates.map((debate) => (
              <li key={debate.id}>
                <AppLink className="app-link" route="debate" params={{ workspaceId, debateId: debate.id }}>
                  {debate.title}
                </AppLink>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

function Activity({ workspaceId, issue, actors }: { workspaceId: string; issue: Issue; actors: Actors }) {
  const t = useMessages("work");
  const ago = useRelativeTime();
  const outcome = useOutcome();
  const activity = useApiQuery(
    "getIssueActivity",
    { workspaceId, issueId: issue.id },
    { refetchInterval: ISSUES_REFRESH_MS },
  );
  const [text, setText, discard] = useDraft(`work.issue-comment.${issue.id}`);
  const comment = useApiMutation("createIssueComment", {
    invalidates: () => [{ method: "getIssueActivity", args: { workspaceId, issueId: issue.id } }],
    onError: (error) => outcome.failed(error),
  });
  const line = useActivityLine(actors);
  const send = () => {
    const body = text.trim();
    if (body === "" || comment.isPending) return;
    comment.mutate(
      { workspaceId, issueId: issue.id, body: { text: body } },
      {
        onSuccess: () => {
          setText("");
          discard();
          outcome.done(t("issue.commented"));
        },
      },
    );
  };

  return (
    <section className="work-section" aria-label={t("issue.activity")}>
      <h2 className="page__heading">{t("issue.activity")}</h2>
      {activity.isPending ? (
        <PartLoading />
      ) : activity.isError && activity.data === undefined ? (
        <PartError
          title={t("issue.activityFailed")}
          error={activity.error}
          onRetry={() => void activity.refetch()}
        />
      ) : activity.data.length === 0 ? (
        <p className="page__muted">{t("issue.noActivity")}</p>
      ) : (
        <ol className="work-timeline">
          {activity.data.map((entry) =>
            entry.kind === "comment" ? (
              <li key={entry.id} className="work-timeline__comment">
                <p className="work-timeline__who">
                  <strong>{actors.name(entry.author)}</strong>{" "}
                  <time className="page__muted" dateTime={entry.createdAt}>
                    {ago(entry.createdAt)}
                  </time>
                </p>
                <RichText text={entry.text} />
              </li>
            ) : (
              <li key={entry.id} className="work-timeline__event">
                <span>{line(entry)}</span>{" "}
                <time className="page__muted" dateTime={entry.createdAt}>
                  {ago(entry.createdAt)}
                </time>
              </li>
            ),
          )}
        </ol>
      )}
      <form
        className="work-comment"
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
      >
        <Field label={t("issue.comment")}>
          <Textarea
            rows={3}
            value={text}
            maxLength={COMMENT_MAX}
            placeholder={t("issue.commentPlaceholder")}
            // What is typed while it goes out would be emptied with what went out.
            disabled={comment.isPending}
            onChange={(event) => setText(event.target.value)}
          />
        </Field>
        <div className="work-comment__send">
          <Button variant="primary" type="submit" disabled={text.trim() === ""} loading={comment.isPending}>
            {t("issue.commentSend")}
          </Button>
        </div>
      </form>
    </section>
  );
}

/** A timeline event in the reader's language: the stages, priorities and people named, not coded. */
function useActivityLine(actors: Actors) {
  const t = useMessages("work");
  const stage = (value: unknown) => {
    const known = STAGES.find((each) => each === value);
    return known === undefined ? String(value ?? "") : t(`stage.${known}`);
  };
  const priority = (value: unknown) => {
    const known = PRIORITIES.find((each) => each === value);
    return known === undefined ? String(value ?? "") : t(`priority.${known}`);
  };
  return (entry: IssueActivity): string => {
    const who = actors.name(entry.author);
    const vars = entry.textVars ?? {};
    const text = (name: string) => String(vars[name] ?? "");
    switch (entry.event) {
      case "created":
        return t("event.created", { who });
      case "title":
        return t("event.title", { who, to: text("to") });
      case "description":
        return t("event.description", { who });
      case "status":
        return t("event.status", { who, from: stage(vars.from), to: stage(vars.to) });
      case "column":
        // A column with no name of its own is saved under its stage.
        return t("event.column", { who, column: stage(vars.column) });
      case "assigned": {
        const type = vars.type === "agent" ? "agent" : "person";
        return t("event.assigned", { who, to: actors.name({ type, id: text("id") }) });
      }
      case "unassigned":
        return t("event.unassigned", { who });
      case "priority":
        return t("event.priority", { who, from: priority(vars.from), to: priority(vars.to) });
      case "due":
        return text("date") === ""
          ? t("event.dueCleared", { who })
          : t("event.due", { who, date: text("date") });
      case "labels":
        return t("event.labels", { who });
      case "criterion_done":
        return t("event.criterion_done", { who, text: text("text") });
      case "criterion_undone":
        return t("event.criterion_undone", { who, text: text("text") });
      case "delegated":
        return t("event.delegated", { who, to: actors.name({ type: "agent", id: text("id") }) });
      case "undelegated":
        return t("event.undelegated", { who });
      case "delegation":
        return t("event.delegation", { who });
      case "field":
        return t("event.field", { who, name: text("name") });
      case "session_cap":
        return text("value") === ""
          ? t("event.sessionCapCleared", { who })
          : t("event.sessionCap", { who, value: text("value") });
      case "parent":
        return t("event.parent", { who });
      case "unparent":
        return t("event.unparent", { who });
      // A blocker kept to a channel this issue isn't comes without its number.
      case "blocked_by":
        return text("number") === ""
          ? t("event.blocked_by_private", { who })
          : t("event.blocked_by", { who, number: text("number") });
      case "unblocked_by":
        return text("number") === ""
          ? t("event.unblocked_by_private", { who })
          : t("event.unblocked_by", { who, number: text("number") });
      case "criteria":
        return t("event.criteria", { who });
      case "evidence":
        return t("event.evidence", { who, text: text("text") });
      case "criteria_checked":
        return t("event.criteria_checked", { who, passed: text("passed"), total: text("total") });
      case "triage_accepted":
        return t("event.triage_accepted", { who });
      case "triage_dismissed":
        return t("event.triage_dismissed", { who });
      default:
        return t("event.other", { who, text: entry.text });
    }
  };
}
