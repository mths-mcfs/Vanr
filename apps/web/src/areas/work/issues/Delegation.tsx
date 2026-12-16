// The issue's agent: handing the issue to the workspace's Principal Agent (one action, no picker), taking it
// back, the delegation limit it works inside, the cap per session, and the sessions tied to the issue as a
// quiet log. An issue an older client handed to another agent still names that agent. What a session spent
// shows only to whoever sees the workspace's spend.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { DelegationLimit, Issue, IssuePatch, IssueSession, IssueSessionState } from "@vanr/contract";
import { Button, Dialog, DialogContent, Field, Group, Input, Row, Textarea } from "@vanr/ui";
import { useState } from "react";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useRelativeTime } from "../../../i18n/relative-time.tsx";
import { PartError, PartLoading } from "../parts.tsx";
import { cleanDelegation, DELEGATION_FIELD_MAX, DELEGATION_KEYS } from "./rules.ts";
import { type Actors, isClosed, Part, useOutcome, usePrincipal, useSeesUsage } from "./shared.tsx";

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
      <LimitFields value={value} onChange={onChange} />
    </fieldset>
  );
}

function LimitFields({
  value,
  onChange,
}: {
  value: DelegationLimit;
  onChange: (next: DelegationLimit) => void;
}) {
  const t = useMessages("work");
  return DELEGATION_KEYS.map((key) => (
    <Field key={key} label={t(`delegation.${key}`)}>
      <Textarea
        rows={2}
        value={value[key] ?? ""}
        maxLength={DELEGATION_FIELD_MAX}
        placeholder={t(`delegation.${key}Hint`)}
        onChange={(event) => onChange({ ...value, [key]: event.target.value })}
      />
    </Field>
  ));
}

/** The delegation limit, edited in a dialog over the page. */
function LimitDialog({
  issue,
  busy,
  onPatch,
  onClose,
}: {
  issue: Issue;
  busy: boolean;
  onPatch: (body: IssuePatch) => void;
  onClose: () => void;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const [limit, setLimit] = useState<DelegationLimit>(issue.delegation ?? {});
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        title={t("delegation.title")}
        description={t("delegation.help")}
        closeLabel={common("action.close")}
        footer={
          <>
            <Button variant="quiet" onClick={onClose}>
              {common("action.cancel")}
            </Button>
            <Button
              variant="primary"
              loading={busy}
              onClick={() => {
                onPatch({ delegation: cleanDelegation(limit) });
                onClose();
              }}
            >
              {t("form.save")}
            </Button>
          </>
        }
      >
        <LimitFields value={limit} onChange={setLimit} />
      </DialogContent>
    </Dialog>
  );
}

/** The agent's part of the issue: who works on it, its limit and cap, and its sessions. */
export function AgentPart({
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
  const outcome = useOutcome();
  const principal = usePrincipal(workspaceId);
  const [limiting, setLimiting] = useState(false);
  const ask = useApiMutation("askIssueAgent", {
    invalidates: () => [
      { method: "getIssueBySeq", args: { workspaceId, issueSeq: String(issue.number) } },
      { method: "getIssueActivity", args: { workspaceId, issueId: issue.id } },
      { method: "listIssueSessions", args: { workspaceId, issueId: issue.id } },
      { method: "listIssues", args: { workspaceId } },
    ],
    onError: (error) => outcome.failed(error),
  });
  const seesUsage = useSeesUsage(workspaceId);
  const delegate = issue.delegate;
  const handable = delegate === null && principal !== null && !isClosed(issue.status);
  const showSessionCap = seesUsage && (delegate !== null || issue.sessionCapUsd !== null);
  return (
    <Part label={t("issue.agent")}>
      <Group>
        <Row
          kind="property"
          title={delegate === null ? t("issue.noAgent") : actors.name(delegate)}
          trailing={
            delegate !== null ? (
              <Button variant="quiet" disabled={busy} onClick={() => onPatch({ delegate: null })}>
                {t("issue.takeBack")}
              </Button>
            ) : handable ? (
              <Button
                variant="primary"
                loading={ask.isPending}
                onClick={() =>
                  ask.mutate(
                    { workspaceId, issueId: issue.id, body: { agentId: principal.id } },
                    { onSuccess: () => outcome.done(t("issue.asked", { name: principal.name })) },
                  )
                }
              >
                {t("issue.handTo", { name: principal.name })}
              </Button>
            ) : undefined
          }
        />
        {delegate !== null && (
          <Row
            kind="property"
            title={t("delegation.title")}
            value={issue.delegation === null ? t("delegation.none") : t("delegation.set")}
            trailing="chevron"
            onClick={() => setLimiting(true)}
          />
        )}
        {showSessionCap && (
          <SessionCap
            key={issue.sessionCapUsd ?? "none"}
            value={issue.sessionCapUsd}
            busy={busy}
            onSave={(sessionCapUsd) => onPatch({ sessionCapUsd })}
          />
        )}
      </Group>
      <Sessions workspaceId={workspaceId} issue={issue} actors={actors} />
      {limiting && (
        <LimitDialog issue={issue} busy={busy} onPatch={onPatch} onClose={() => setLimiting(false)} />
      )}
    </Part>
  );
}

export function parseSessionCap(text: string): { value: number | null; valid: boolean } {
  const parsed = text.trim() === "" ? null : Number(text.replace(",", "."));
  const valid = parsed === null || (Number.isFinite(parsed) && parsed > 0 && parsed <= SESSION_CAP_MAX);
  return { value: valid ? parsed : null, valid };
}

/** The cap per session as a row: empty takes it away; saves on blur/Enter or binds to controlled form text. */
export function SessionCap({
  value,
  text: controlledText,
  busy,
  onSave,
  onTextChange,
}: {
  value: number | null;
  text?: string;
  busy: boolean;
  onSave?: (cap: number | null) => void;
  onTextChange?: (next: string) => void;
}) {
  const t = useMessages("work");
  const [localText, setLocalText] = useState(value === null ? "" : String(value));
  const text = controlledText ?? localText;
  const parsed = parseSessionCap(text);
  const commit = () => {
    if (onSave !== undefined && parsed.valid && parsed.value !== value) onSave(parsed.value);
  };
  return (
    <Row
      kind="property"
      className="work-issue__edit work-issue__cap"
      title={t("issue.sessionCap")}
      detail={
        parsed.valid ? undefined : (
          <span className="work-error" role="alert">
            {t("issue.sessionCapInvalid", { max: SESSION_CAP_MAX })}
          </span>
        )
      }
      value={
        <Input
          size="sm"
          aria-label={t("issue.sessionCap")}
          aria-invalid={!parsed.valid || undefined}
          inputMode="decimal"
          placeholder={t("issue.sessionCapNone")}
          value={text}
          disabled={busy}
          onChange={(event) => {
            const next = event.target.value;
            if (controlledText === undefined) setLocalText(next);
            onTextChange?.(next);
          }}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter" && onSave !== undefined) commit();
          }}
        />
      }
    />
  );
}

/** A session's state in words; one that waits for the person is the only amber. */
function stateTone(state: IssueSessionState) {
  return state === "awaiting_input" ? "decision" : "muted";
}

/** One session as rows: its agent and state, what started it and what it spent, then what it did. */
function SessionRows({ issue, session, actors }: { issue: Issue; session: IssueSession; actors: Actors }) {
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
    <>
      <Row
        // The agent part names the agent working now; an older session of another one says whose it was.
        title={
          session.agentId === issue.delegate?.id
            ? t(`session.trigger.${session.trigger}`)
            : `${actors.name({ type: "agent", id: session.agentId })} · ${t(`session.trigger.${session.trigger}`)}`
        }
        detail={[ago(session.lastActivityAt), spent].filter((part) => part !== null).join(" · ")}
        value={t(`session.state.${session.state}`)}
        valueTone={stateTone(session.state)}
      />
      {session.reason !== null && (session.state === "error" || session.state === "canceled") && (
        <Row kind="property" className="work-issue__note" title={reason(session.reason)} />
      )}
      {brief !== null &&
        DELEGATION_KEYS.filter((key) => brief[key] !== undefined).map((key) => (
          <Row
            key={key}
            kind="property"
            className="work-issue__note"
            title={
              <>
                <span className="work-issue__key">{t(`delegation.${key}`)}</span> {brief[key]}
              </>
            }
          />
        ))}
      {session.activities === null || session.activities === undefined ? (
        <Row kind="property" className="work-issue__note work-issue__quiet" title={t("session.private")} />
      ) : session.activities.length === 0 ? (
        <Row kind="property" className="work-issue__quiet" title={t("session.noActivity")} />
      ) : (
        session.activities.map((activity) => (
          <Row
            key={`${activity.runId}:${activity.seq}`}
            kind="property"
            className="work-issue__note"
            title={activity.kind === "action" ? <code>{activity.tool}</code> : activity.text}
            detail={t(`session.kind.${activity.kind}`)}
            {...(activity.kind === "action" &&
              activity.ok === false && {
                value: <span className="work-error">{t("session.failed")}</span>,
              })}
          />
        ))
      )}
    </>
  );
}

/** The sessions tied to the issue: the newest one open, the earlier ones behind a row. */
function Sessions({ workspaceId, issue, actors }: { workspaceId: string; issue: Issue; actors: Actors }) {
  const t = useMessages("work");
  const [older, setOlder] = useState(false);
  const sessions = useApiQuery("listIssueSessions", { workspaceId, issueId: issue.id });
  const failed = sessions.isError && sessions.data === undefined;
  // Without a delegate only past sessions show, but a read that failed still says so.
  if (issue.delegate === null && !failed && (sessions.data?.length ?? 0) === 0) return null;
  const [latest, ...earlier] = sessions.data ?? [];
  return (
    <section className="work-issue__sessions" aria-label={t("session.title")}>
      {sessions.isPending ? (
        <PartLoading />
      ) : failed ? (
        <PartError
          title={t("session.failedToLoad")}
          error={sessions.error}
          onRetry={() => void sessions.refetch()}
        />
      ) : (
        <Group>
          {latest === undefined ? (
            <Row kind="property" className="work-issue__quiet" title={t("session.none")} />
          ) : (
            <SessionRows issue={issue} session={latest} actors={actors} />
          )}
          {earlier.length > 0 && (
            <Row
              kind="property"
              title={t("session.older", { count: earlier.length })}
              trailing={older ? null : "chevron"}
              onClick={() => setOlder(!older)}
            />
          )}
          {older &&
            earlier.map((session) => (
              <SessionRows key={session.id} issue={issue} session={session} actors={actors} />
            ))}
        </Group>
      )}
    </section>
  );
}
