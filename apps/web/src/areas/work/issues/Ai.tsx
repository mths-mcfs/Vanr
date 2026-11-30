// AI on issues: the triage on the issue's side (a suggestion and its reason, applied piece by piece) and
// an issue drafted from a conversation, which opens "New issue" filled in for the person to review. The agent
// picked does the work and pays for it.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Issue, IssueColumn, IssuePatch, IssueSpec } from "@vanr/contract";
import { Button, Checkbox, Dialog, DialogContent } from "@vanr/ui";
import { Sparkles } from "lucide-react";
import { useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { PartError } from "../parts.tsx";
import { AgentPick, useAgentChoice } from "./Criteria.tsx";
import { NewIssueDialog } from "./NewIssue.tsx";
import { type SuggestionKey, suggestionKeys, triagePatch } from "./rules.ts";
import { type Actors, useActors, useColumnName, useOutcome } from "./shared.tsx";

/** Triage on the issue's side: ask for the suggestion, read its reason, apply what stays picked. */
export function TriagePanel({
  workspaceId,
  issue,
  actors,
  columns,
  busy,
  onPatch,
}: {
  workspaceId: string;
  issue: Issue;
  actors: Actors;
  columns: IssueColumn[];
  busy: boolean;
  onPatch: (body: IssuePatch) => void;
}) {
  const t = useMessages("work");
  const outcome = useOutcome();
  const columnName = useColumnName();
  const [agentId, setAgentId] = useAgentChoice(actors);
  const [unpicked, setUnpicked] = useState<ReadonlySet<SuggestionKey>>(new Set());
  const suggest = useApiMutation("triageIssue", {
    invalidates: () => [
      { method: "getIssueBySeq", args: { workspaceId, issueSeq: String(issue.number) } },
      { method: "listIssues", args: { workspaceId } },
    ],
    onError: (error) => outcome.failed(error),
  });
  const triage = issue.triage;
  const pending = triage?.state === "pending" ? triage : null;
  const keys = pending === null ? [] : suggestionKeys(pending);
  const line = (key: SuggestionKey): string => {
    const suggestion = pending?.suggestion ?? {};
    switch (key) {
      case "priority":
        return t("triage.priority", { value: t(`priority.${suggestion.priority ?? "none"}`) });
      case "labels":
        return t("triage.labels", { value: (suggestion.labels ?? []).join(", ") });
      case "assignee":
        return t("triage.assignee", {
          value: actors.name({ type: "person", id: suggestion.assignee ?? "" }),
        });
      case "delegate":
        return t("triage.delegate", { value: actors.name({ type: "agent", id: suggestion.delegate ?? "" }) });
      case "columnId": {
        const column = columns.find((each) => each.id === suggestion.columnId);
        return t("triage.column", { value: column === undefined ? "" : columnName(column) });
      }
    }
  };
  return (
    <section className="work-ai" aria-label={t("triage.title")}>
      <h2 className="page__heading">
        <Sparkles size={14} aria-hidden="true" /> {t("triage.title")}
      </h2>
      {pending !== null ? (
        <>
          {pending.reason !== "" && (
            <p>
              <span className="page__muted">{t("triage.reason")}: </span>
              {pending.reason}
            </p>
          )}
          {keys.length === 0 ? (
            <p className="page__muted">{t("triage.empty")}</p>
          ) : (
            <ul className="work-checklist">
              {keys.map((key) => (
                <li key={key}>
                  <Checkbox
                    label={line(key)}
                    checked={!unpicked.has(key)}
                    onCheckedChange={(on) => {
                      const next = new Set(unpicked);
                      if (on === true) next.delete(key);
                      else next.add(key);
                      setUnpicked(next);
                    }}
                  />
                </li>
              ))}
            </ul>
          )}
          <div className="work-actions">
            <Button variant="ghost" disabled={busy} onClick={() => onPatch({ triage: "dismissed" })}>
              {t("triage.dismiss")}
            </Button>
            <Button
              variant="primary"
              disabled={busy || keys.every((key) => unpicked.has(key))}
              onClick={() => onPatch(triagePatch(issue, new Set(keys.filter((key) => !unpicked.has(key)))))}
            >
              {t("triage.apply")}
            </Button>
          </div>
        </>
      ) : (
        <>
          {triage !== null && (
            <p className="page__muted">
              {triage.state === "accepted" ? t("triage.accepted") : t("triage.dismissed")}
            </p>
          )}
          <p className="page__muted">{t("triage.help")}</p>
          <AgentPick actors={actors} value={agentId} onChange={setAgentId} />
          <div className="work-actions">
            <Button
              disabled={agentId === ""}
              loading={suggest.isPending}
              onClick={() =>
                suggest.mutate(
                  { workspaceId, issueId: issue.id, body: { agentId } },
                  { onSuccess: () => setUnpicked(new Set()) },
                )
              }
            >
              {t("triage.suggest")}
            </Button>
          </div>
        </>
      )}
    </section>
  );
}

/** An issue from a conversation: pick the agent, it writes a draft, and "New issue" opens filled in. */
export function SpecFromConversation({
  workspaceId,
  channelId,
  threadId,
  messageId,
  onClose,
}: {
  workspaceId: string;
  channelId: string;
  /** The thread the issue comes from; without one, the channel's last messages up to `messageId`. */
  threadId: string | null;
  messageId: string;
  onClose: () => void;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const describe = useErrorMessage("work");
  const actors = useActors(workspaceId);
  const columns = useApiQuery("listIssueColumns", { workspaceId });
  const [agentId, setAgentId] = useAgentChoice(actors);
  const [spec, setSpec] = useState<IssueSpec | null>(null);
  const draft = useApiMutation("draftIssueSpec");
  if (spec !== null && columns.data !== undefined)
    return (
      <NewIssueDialog
        workspaceId={workspaceId}
        columns={columns.data}
        actors={actors}
        initial={{
          title: spec.title,
          text: [spec.description, ...spec.criteria.map((criterion) => `- ${criterion}`)]
            .filter((part) => part !== "")
            .join("\n\n"),
          subIssues: spec.subIssues,
          // The issue keeps the conversation's channel: one from a private channel stays inside it.
          channelId,
        }}
        openCreated
        onClose={onClose}
      />
    );
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        title={t("spec.title")}
        description={t("spec.help")}
        closeLabel={common("action.close")}
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>
              {common("action.cancel")}
            </Button>
            <Button
              variant="primary"
              icon={<Sparkles size={14} />}
              disabled={agentId === "" || columns.data === undefined}
              loading={draft.isPending}
              onClick={() =>
                draft.mutate(
                  {
                    workspaceId,
                    body: { agentId, channelId, ...(threadId === null ? { messageId } : { threadId }) },
                  },
                  { onSuccess: (written) => setSpec(written) },
                )
              }
            >
              {t("spec.write")}
            </Button>
          </>
        }
      >
        <AgentPick actors={actors} value={agentId} onChange={setAgentId} />
        {columns.isError && columns.data === undefined && (
          <PartError
            title={t("issue.columnsFailed")}
            error={columns.error}
            onRetry={() => void columns.refetch()}
          />
        )}
        {draft.isError && (
          <p className="work-error" role="alert">
            {describe(draft.error)}
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}
