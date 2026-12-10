// AI on issues, done by the workspace's agent: the triage (a suggestion and its reason, applied piece by
// piece, asked for from the page's "more" menu) and an issue drafted from a conversation, which opens
// "New issue" filled in for the person to review. The agent does the work and pays for it.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Issue, IssueColumn, IssuePatch, IssueSpec } from "@vanr/contract";
import { Button, Checkbox, Dialog, DialogContent, Group, GroupActions, Row } from "@vanr/ui";
import { Sparkles } from "lucide-react";
import { useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { PartError } from "../parts.tsx";
import { NewIssueDialog } from "./NewIssue.tsx";
import { type SuggestionKey, suggestionKeys, triagePatch } from "./rules.ts";
import { type Actors, Part, useActors, useColumnName, useOutcome, usePrincipal } from "./shared.tsx";

/** Asking the workspace's agent for a triage; `null` when there is no agent to ask or one already waits. */
export function useSuggestTriage(workspaceId: string, issue: Issue) {
  const outcome = useOutcome();
  const principal = usePrincipal(workspaceId);
  const suggest = useApiMutation("triageIssue", {
    invalidates: () => [
      { method: "getIssueBySeq", args: { workspaceId, issueSeq: String(issue.number) } },
      { method: "listIssues", args: { workspaceId } },
    ],
    onError: (error) => outcome.failed(error),
  });
  if (principal === null || issue.triage?.state === "pending") return null;
  return {
    pending: suggest.isPending,
    run: () => suggest.mutate({ workspaceId, issueId: issue.id, body: { agentId: principal.id } }),
  };
}

/** A triage that waits: its reason, each change to keep or leave, and the two answers. */
export function Triage({
  issue,
  actors,
  columns,
  busy,
  onPatch,
}: {
  issue: Issue;
  actors: Actors;
  columns: IssueColumn[];
  busy: boolean;
  onPatch: (body: IssuePatch) => void;
}) {
  const t = useMessages("work");
  const columnName = useColumnName();
  const [unpicked, setUnpicked] = useState<ReadonlySet<SuggestionKey>>(new Set());
  const triage = issue.triage;
  if (triage?.state !== "pending") return null;
  const keys = suggestionKeys(triage);
  const line = (key: SuggestionKey): string => {
    const suggestion = triage.suggestion;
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
    <Part label={t("triage.title")}>
      <Group>
        {triage.reason !== "" && (
          <Row
            kind="property"
            className="work-issue__note"
            leading={<Sparkles size={14} aria-hidden="true" className="work-issue__spark" />}
            title={triage.reason}
          />
        )}
        {keys.length === 0 ? (
          <Row kind="property" className="work-issue__quiet" title={t("triage.empty")} />
        ) : (
          keys.map((key) => (
            <Row
              key={key}
              kind="property"
              className="work-criterion"
              title={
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
              }
            />
          ))
        )}
        <GroupActions>
          <Button variant="quiet" disabled={busy} onClick={() => onPatch({ triage: "dismissed" })}>
            {t("triage.dismiss")}
          </Button>
          <Button
            variant="primary"
            disabled={busy || keys.every((key) => unpicked.has(key))}
            onClick={() => onPatch(triagePatch(issue, new Set(keys.filter((key) => !unpicked.has(key)))))}
          >
            {t("triage.apply")}
          </Button>
        </GroupActions>
      </Group>
    </Part>
  );
}

/** An issue from a conversation: the workspace's agent writes a draft, and "New issue" opens filled in. */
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
  const principal = usePrincipal(workspaceId);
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
            <Button variant="quiet" onClick={onClose}>
              {common("action.cancel")}
            </Button>
            <Button
              variant="primary"
              icon={<Sparkles size={14} />}
              disabled={principal === null || columns.data === undefined}
              loading={draft.isPending}
              onClick={() =>
                principal !== null &&
                draft.mutate(
                  {
                    workspaceId,
                    body: {
                      agentId: principal.id,
                      channelId,
                      ...(threadId === null ? { messageId } : { threadId }),
                    },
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
        {principal === null && <p className="page__muted">{t("ai.noAgent")}</p>}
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
