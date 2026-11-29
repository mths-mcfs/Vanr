// An issue's parent, its sub-issues and what blocks it. A sub-issue is made right here; a blocker is
// picked among the open issues the person sees, and the server refuses one that would close a loop.
// Only issues the reader may see come back from the server, so a private one never shows here.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Issue, IssueColumn, IssueRef } from "@vanr/contract";
import { Button, Select, SelectItem } from "@vanr/ui";
import { Plus, X } from "lucide-react";
import { useState } from "react";
import { AppLink } from "../../../app/navigation.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { NewIssueDialog } from "./NewIssue.tsx";
import { type Actors, isClosed, StageDot, useOutcome } from "./shared.tsx";

function Ref({
  workspaceId,
  issue,
}: {
  workspaceId: string;
  issue: Pick<IssueRef, "id" | "number" | "title"> & { status?: IssueRef["status"] };
}) {
  const t = useMessages("work");
  return (
    <span className="work-relation">
      {issue.status !== undefined && <StageDot stage={issue.status} />}
      <AppLink className="app-link" route="issue" params={{ workspaceId, issueSeq: String(issue.number) }}>
        <span className="work-issue__number">#{issue.number}</span> {issue.title}
      </AppLink>
      {issue.status !== undefined && <span className="page__muted">{t(`stage.${issue.status}`)}</span>}
    </span>
  );
}

export function Relations({
  workspaceId,
  issue,
  columns,
  actors,
}: {
  workspaceId: string;
  issue: Issue;
  columns: IssueColumn[];
  actors: Actors;
}) {
  const t = useMessages("work");
  const outcome = useOutcome();
  const [creating, setCreating] = useState(false);
  const [blocker, setBlocker] = useState("");
  const all = useApiQuery("listIssues", { workspaceId }, { enabled: !isClosed(issue.status) });
  const refreshes = () => [
    { method: "getIssueBySeq" as const, args: { workspaceId, issueSeq: String(issue.number) } },
    { method: "getIssueActivity" as const, args: { workspaceId, issueId: issue.id } },
    { method: "listIssues" as const, args: { workspaceId } },
  ];
  const block = useApiMutation("addIssueBlocker", {
    invalidates: refreshes,
    onError: (error) => outcome.failed(error),
  });
  const unblock = useApiMutation("removeIssueBlocker", {
    invalidates: refreshes,
    onError: (error) => outcome.failed(error),
  });
  const taken = new Set([issue.id, ...issue.blockedBy.map((each) => each.id)]);
  const candidates = (all.data ?? []).filter((each) => !taken.has(each.id) && !isClosed(each.status));

  return (
    <section className="work-section work-relations" aria-label={t("relations.title")}>
      {issue.parent !== null && (
        <p>
          {t("relations.parent")}: <Ref workspaceId={workspaceId} issue={issue.parent} />
        </p>
      )}
      <header className="work-section__head">
        <h2 className="page__heading">{t("issue.subIssues")}</h2>
        <Button size="sm" variant="ghost" icon={<Plus size={14} />} onClick={() => setCreating(true)}>
          {t("relations.addSub")}
        </Button>
      </header>
      {issue.subIssues.length === 0 ? (
        <p className="page__muted">{t("relations.noSub")}</p>
      ) : (
        <ul className="work-relations__list">
          {issue.subIssues.map((sub) => (
            <li key={sub.id}>
              <Ref workspaceId={workspaceId} issue={sub} />
            </li>
          ))}
        </ul>
      )}
      <h2 className="page__heading">{t("relations.blockedBy")}</h2>
      {issue.blockedBy.length === 0 ? (
        <p className="page__muted">{t("relations.notBlocked")}</p>
      ) : (
        <ul className="work-relations__list">
          {issue.blockedBy.map((each) => (
            <li key={each.id}>
              <Ref workspaceId={workspaceId} issue={each} />
              <Button
                size="sm"
                variant="ghost"
                icon={<X size={14} />}
                aria-label={t("relations.unblock", { number: each.number })}
                loading={unblock.isPending && unblock.variables?.blockerId === each.id}
                onClick={() => unblock.mutate({ workspaceId, issueId: issue.id, blockerId: each.id })}
              />
            </li>
          ))}
        </ul>
      )}
      {candidates.length > 0 && (
        <div className="work-relations__add">
          <Select
            value={blocker}
            onValueChange={setBlocker}
            aria-label={t("relations.addBlocker")}
            placeholder={t("relations.addBlocker")}
          >
            {candidates.map((each) => (
              <SelectItem key={each.id} value={each.id}>
                {`#${each.number} ${each.title}`}
              </SelectItem>
            ))}
          </Select>
          <Button
            size="sm"
            disabled={blocker === ""}
            loading={block.isPending}
            onClick={() =>
              block.mutate(
                { workspaceId, issueId: issue.id, body: { issueId: blocker } },
                { onSuccess: () => setBlocker("") },
              )
            }
          >
            {t("form.add")}
          </Button>
        </div>
      )}
      {issue.blocks.length > 0 && (
        <>
          <h2 className="page__heading">{t("relations.blocks")}</h2>
          <ul className="work-relations__list">
            {issue.blocks.map((each) => (
              <li key={each.id}>
                <Ref workspaceId={workspaceId} issue={each} />
              </li>
            ))}
          </ul>
        </>
      )}
      {creating && (
        <NewIssueDialog
          workspaceId={workspaceId}
          columns={columns}
          actors={actors}
          parent={{ id: issue.id, number: issue.number, title: issue.title }}
          onClose={() => setCreating(false)}
        />
      )}
    </section>
  );
}
