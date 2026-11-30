// The agent an issue is delegated to, apart from its assignee (always a person): who it is, the
// delegation limit it works inside, and the session tied to the issue that moves with its run. Only agents
// the person may talk to are offered, because delegating starts the work at once and the server refuses
// any other. What a session spent shows only to whoever sees the workspace's spend.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { DelegationLimit, Issue, IssuePatch, IssueSession } from "@vanr/contract";
import { Button, Field, Input, Select, SelectItem, StatusBadge, Textarea } from "@vanr/ui";
import { useState } from "react";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useRelativeTime } from "../../../i18n/relative-time.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { cleanDelegation, DELEGATION_FIELD_MAX, DELEGATION_KEYS, SESSION_STATUS } from "./rules.ts";
import { type Actors, isClosed, NOBODY, useOutcome } from "./shared.tsx";

/** The highest session cap the server takes, in dollars. */
export const SESSION_CAP_MAX = 1000;

const REASONS = [
  "interrupted",
  "budget",
  "session_budget",
  "audience",
  "not_in_channel",
  "personal_plan",
] as const;

/** A stop reason in words; an unknown one is a code for the server's logs and never shows as it came. */
export function useReason() {
  const t = useMessages("work");
  return (reason: string | null) => {
    const known = REASONS.find((each) => each === reason);
    return t(known === undefined ? "reason.unknown" : `reason.${known}`);
  };
}

/** The five fields of a delegation limit: what the agent aims at, where it may act and when it calls someone. */
export function DelegationFields({
  value,
  disabled = false,
  onChange,
}: {
  value: DelegationLimit;
  disabled?: boolean;
  onChange: (next: DelegationLimit) => void;
}) {
  const t = useMessages("work");
  return (
    <fieldset className="work-delegation" disabled={disabled}>
      <legend className="work-delegation__title">{t("delegation.title")}</legend>
      <p className="page__muted">{t("delegation.help")}</p>
      {DELEGATION_KEYS.map((key) => (
        <Field key={key} label={t(`delegation.${key}`)}>
          <Textarea
            rows={2}
            value={value[key] ?? ""}
            maxLength={DELEGATION_FIELD_MAX}
            placeholder={t(`delegation.${key}Hint`)}
            onChange={(event) => onChange({ ...value, [key]: event.target.value })}
          />
        </Field>
      ))}
    </fieldset>
  );
}

/** The delegate's field and its limit, or handing the issue to an agent while nobody has it. */
export function Delegate({
  workspaceId,
  issue,
  actors,
  busy,
  onPatch,
}: {
  workspaceId: string;
  issue: Issue;
  actors: Actors;
  busy: boolean;
  onPatch: (body: IssuePatch) => void;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const [editing, setEditing] = useState<DelegationLimit | null>(null);
  const current = issue.delegate;
  // The delegate there now is offered even when the person may no longer talk to it, so the field says who it is.
  const offered = actors.agents.filter((agent) => agent.reachable || agent.id === current?.id);
  return (
    <>
      <Field label={t("issue.delegate")} hint={t("issue.delegateHint")}>
        <Select
          value={current === null ? NOBODY : current.id}
          disabled={busy}
          onValueChange={(value) =>
            onPatch({ delegate: value === NOBODY ? null : { type: "agent", id: value } })
          }
        >
          <SelectItem value={NOBODY}>{t("issue.noAgent")}</SelectItem>
          {offered.map((agent) => (
            <SelectItem key={agent.id} value={agent.id}>
              {`${agent.name} (@${agent.handle})`}
            </SelectItem>
          ))}
        </Select>
      </Field>
      {current !== null &&
        (editing === null ? (
          <Button size="sm" variant="ghost" onClick={() => setEditing(issue.delegation ?? {})}>
            {issue.delegation === null ? t("delegation.add") : t("delegation.edit")}
          </Button>
        ) : (
          <div className="work-stack">
            <DelegationFields value={editing} onChange={setEditing} />
            <div className="work-actions">
              <Button variant="ghost" onClick={() => setEditing(null)}>
                {common("action.cancel")}
              </Button>
              <Button
                variant="primary"
                loading={busy}
                onClick={() => {
                  onPatch({ delegation: cleanDelegation(editing) });
                  setEditing(null);
                }}
              >
                {t("form.save")}
              </Button>
            </div>
          </div>
        ))}
      {current === null && !isClosed(issue.status) && actors.reachable.length > 0 && (
        <AskAgent workspaceId={workspaceId} issue={issue} actors={actors} />
      )}
    </>
  );
}

function AskAgent({ workspaceId, issue, actors }: { workspaceId: string; issue: Issue; actors: Actors }) {
  const t = useMessages("work");
  const outcome = useOutcome();
  const [agentId, setAgentId] = useState("");
  const [limit, setLimit] = useState<DelegationLimit>({});
  const ask = useApiMutation("askIssueAgent", {
    invalidates: () => [
      { method: "getIssueBySeq", args: { workspaceId, issueSeq: String(issue.number) } },
      { method: "getIssueActivity", args: { workspaceId, issueId: issue.id } },
      { method: "listIssueSessions", args: { workspaceId, issueId: issue.id } },
      { method: "listIssues", args: { workspaceId } },
    ],
    onError: (error) => outcome.failed(error),
  });
  return (
    <section className="work-issue__ask" aria-label={t("issue.ask")}>
      <h2 className="page__heading">{t("issue.ask")}</h2>
      <p className="page__muted">{t("issue.askHint")}</p>
      <Field label={t("issue.askPick")}>
        <Select value={agentId} onValueChange={setAgentId} placeholder={t("issue.askPick")}>
          {actors.reachable.map((agent) => (
            <SelectItem key={agent.id} value={agent.id}>
              {agent.name}
            </SelectItem>
          ))}
        </Select>
      </Field>
      {agentId !== "" && <DelegationFields value={limit} onChange={setLimit} />}
      <Button
        disabled={agentId === ""}
        loading={ask.isPending}
        onClick={() =>
          ask.mutate(
            { workspaceId, issueId: issue.id, body: { agentId, delegation: cleanDelegation(limit) } },
            {
              onSuccess: () =>
                outcome.done(t("issue.asked", { name: actors.name({ type: "agent", id: agentId }) })),
            },
          )
        }
      >
        {t("issue.askSend")}
      </Button>
    </section>
  );
}

/** The cap per session: empty takes it away; saved when the field is left or on Enter. */
export function SessionCap({
  value,
  busy,
  onSave,
}: {
  value: number | null;
  busy: boolean;
  onSave: (cap: number | null) => void;
}) {
  const t = useMessages("work");
  const [text, setText] = useState(value === null ? "" : String(value));
  const parsed = text.trim() === "" ? null : Number(text.replace(",", "."));
  const valid = parsed === null || (Number.isFinite(parsed) && parsed > 0 && parsed <= SESSION_CAP_MAX);
  const commit = () => {
    if (valid && parsed !== value) onSave(parsed);
  };
  return (
    <Field
      label={t("issue.sessionCap")}
      hint={t("issue.sessionCapHint")}
      {...(!valid && { error: t("issue.sessionCapInvalid", { max: SESSION_CAP_MAX }) })}
    >
      <Input
        inputMode="decimal"
        placeholder={t("issue.sessionCapNone")}
        value={text}
        disabled={busy}
        onChange={(event) => setText(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit();
        }}
      />
    </Field>
  );
}

/** One session: its agent and state, what started it, when it last moved and, for who may, what it spent. */
export function SessionView({ session, actors }: { session: IssueSession; actors: Actors }) {
  const t = useMessages("work");
  const { locale } = useLocale();
  const ago = useRelativeTime();
  const reason = useReason();
  const usd = new Intl.NumberFormat(locale, { style: "currency", currency: "USD", maximumFractionDigits: 4 });
  const brief = session.brief;
  const spent =
    session.costUsd === null
      ? null
      : session.capUsd === null
        ? t("session.cost", { value: usd.format(session.costUsd) })
        : t("session.costOfCap", { value: usd.format(session.costUsd), cap: usd.format(session.capUsd) });
  return (
    <div className="work-session">
      <p className="work-session__head">
        <strong>{actors.name({ type: "agent", id: session.agentId })}</strong>
        <StatusBadge status={SESSION_STATUS[session.state]} label={t(`session.state.${session.state}`)} />
        <span className="page__muted">
          {[t(`session.trigger.${session.trigger}`), ago(session.lastActivityAt), spent]
            .filter((part) => part !== null)
            .join(" · ")}
        </span>
      </p>
      {session.reason !== null && (session.state === "error" || session.state === "canceled") && (
        <p className="page__muted">{reason(session.reason)}</p>
      )}
      {brief !== null && (
        <details className="work-session__brief">
          <summary>{t("delegation.title")}</summary>
          <dl>
            {DELEGATION_KEYS.filter((key) => brief[key] !== undefined).map((key) => (
              <div key={key}>
                <dt>{t(`delegation.${key}`)}</dt>
                <dd>{brief[key]}</dd>
              </div>
            ))}
          </dl>
        </details>
      )}
      {session.activities === null || session.activities === undefined ? (
        <p className="page__muted">{t("session.private")}</p>
      ) : session.activities.length === 0 ? (
        <p className="page__muted">{t("session.noActivity")}</p>
      ) : (
        <ol className="work-session__acts">
          {session.activities.map((activity) => (
            <li key={`${activity.runId}:${activity.seq}`} data-kind={activity.kind}>
              <span className="page__muted">{t(`session.kind.${activity.kind}`)}</span>{" "}
              {activity.kind === "action" ? (
                <>
                  <code>{activity.tool}</code>
                  {activity.ok === false && (
                    <span className="work-session__failed">{t("session.failed")}</span>
                  )}
                </>
              ) : (
                <span className="work-session__text">{activity.text}</span>
              )}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/** The session tied to the issue: the newest one open, the earlier ones folded away. */
export function SessionPanel({
  workspaceId,
  issue,
  actors,
}: {
  workspaceId: string;
  issue: Issue;
  actors: Actors;
}) {
  const t = useMessages("work");
  const sessions = useApiQuery("listIssueSessions", { workspaceId, issueId: issue.id });
  const failed = sessions.isError && sessions.data === undefined;
  // Without a delegate the panel shows only past sessions, but a read that failed still says so.
  if (issue.delegate === null && !failed && (sessions.data?.length ?? 0) === 0) return null;
  const [latest, ...older] = sessions.data ?? [];
  return (
    <section className="work-section" aria-label={t("session.title")}>
      <h2 className="page__heading">{t("session.title")}</h2>
      {sessions.isPending ? (
        <PartLoading />
      ) : failed ? (
        <PartError
          title={t("session.failedToLoad")}
          error={sessions.error}
          onRetry={() => void sessions.refetch()}
        />
      ) : latest === undefined ? (
        <p className="page__muted">{t("session.none")}</p>
      ) : (
        <SessionView session={latest} actors={actors} />
      )}
      {older.length > 0 && (
        <details className="work-session__older">
          <summary>{t("session.older", { count: older.length })}</summary>
          {older.map((session) => (
            <SessionView key={session.id} session={session} actors={actors} />
          ))}
        </details>
      )}
    </section>
  );
}
