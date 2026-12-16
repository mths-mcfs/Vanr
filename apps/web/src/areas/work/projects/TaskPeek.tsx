// Shared side-peek panel for an issue, reused by Issues, ProjectShell and My Work.
// Keyed by sequence number so switching tasks resets local editors, and discards any cached
// issue immediately when a read fails (especially 404 after access revocation).
import { isApiError } from "@vanr/client";
import { useApiQuery } from "@vanr/client/react";
import type { IssueColumn } from "@vanr/contract";
import { Button } from "@vanr/ui";
import { X } from "lucide-react";
import { useMessages } from "../../../i18n/react.tsx";
import { IssueDetail } from "../issues/Issue.tsx";
import { ISSUES_REFRESH_MS } from "../issues/shared.tsx";
import { PartError, PartLoading } from "../parts.tsx";

const NUMBER = /^[1-9][0-9]{0,9}$/;

export type TaskPeekProps = {
  workspaceId: string;
  issueSeq: number | string;
  columns?: readonly IssueColumn[];
  onClose: () => void;
};

/** Side-peek landmark for one issue, keyed by workspace and sequence number. */
export function TaskPeek({ workspaceId, issueSeq, columns, onClose }: TaskPeekProps) {
  const t = useMessages("work");
  const seq = String(issueSeq);
  return (
    <aside className="work-peek" aria-label={t("peek.label")}>
      <TaskPeekBody
        key={`${workspaceId}/${seq}`}
        workspaceId={workspaceId}
        issueSeq={seq}
        columns={columns}
        onClose={onClose}
      />
    </aside>
  );
}

function PeekHeader({ onClose }: { onClose: () => void }) {
  const common = useMessages("common");
  return (
    <div className="work-detail__actions">
      <Button
        size="sm"
        variant="ghost"
        icon={<X size={14} />}
        aria-label={common("action.close")}
        onClick={onClose}
      />
    </div>
  );
}

function PeekMissing({ onClose }: { onClose: () => void }) {
  const t = useMessages("work");
  return (
    <div className="work-detail work-detail--peek">
      <PeekHeader onClose={onClose} />
      <div className="work-issue__missing">
        <p className="work-issue__lead">{t("issue.missing.title")}</p>
        <p className="work-issue__quiet">{t("issue.missing.body")}</p>
      </div>
    </div>
  );
}

function TaskPeekBody({
  workspaceId,
  issueSeq,
  columns,
  onClose,
}: {
  workspaceId: string;
  issueSeq: string;
  columns?: readonly IssueColumn[];
  onClose: () => void;
}) {
  const t = useMessages("work");
  const valid = NUMBER.test(issueSeq);
  const issue = useApiQuery(
    "getIssueBySeq",
    { workspaceId, issueSeq },
    { enabled: valid, refetchInterval: ISSUES_REFRESH_MS },
  );

  if (!valid) return <PeekMissing onClose={onClose} />;
  if (issue.isPending) {
    return (
      <div className="work-detail work-detail--peek">
        <PeekHeader onClose={onClose} />
        <PartLoading />
      </div>
    );
  }
  // An error on a later read (for example 404 after access revocation) always wins over cached data.
  if (issue.isError) {
    if (isApiError(issue.error) && (issue.error.status === 404 || issue.error.status === 403)) {
      return <PeekMissing onClose={onClose} />;
    }
    return (
      <div className="work-detail work-detail--peek">
        <PeekHeader onClose={onClose} />
        <PartError title={t("issue.failed")} error={issue.error} onRetry={() => void issue.refetch()} />
      </div>
    );
  }

  return (
    <IssueDetail
      key={issue.data.id}
      workspaceId={workspaceId}
      issue={issue.data}
      {...(columns !== undefined && { columns })}
      peek
      sourceFetching={issue.isFetching}
      onClose={onClose}
    />
  );
}
