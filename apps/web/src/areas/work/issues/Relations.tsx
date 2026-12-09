// What an issue is tied to, as rows that open it: its parent, its sub-issues, what blocks it and what it
// blocks, its pull requests and its debates. A sub-issue is made right here; a blocker is picked among the
// open issues the person sees, and the server refuses one that would close a loop. Only issues the reader may
// see come back from the server, so a private one never shows here.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Issue, IssueColumn, IssueRef } from "@vanr/contract";
import { Button, Group, GroupActions, Row, Select, SelectItem } from "@vanr/ui";
import { Plus, X } from "lucide-react";
import { type ComponentPropsWithoutRef, useState } from "react";
import { AppLink } from "../../../app/navigation.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { safeHref } from "../RichText.tsx";
import { NewIssueDialog } from "./NewIssue.tsx";
import { type Actors, isClosed, Part, useOutcome } from "./shared.tsx";

/** An address outside Vanr, opened in a new tab. The row it is given to fills it with its content. */
function OutLink(props: ComponentPropsWithoutRef<"a">) {
  return <a {...props} target="_blank" rel="noopener noreferrer" />;
}

type Related = Pick<IssueRef, "id" | "number" | "title"> & { status?: IssueRef["status"] };

/** "#12 Title": the number quiet, the title as it was written. */
function Name({ issue }: { issue: Related }) {
  return (
    <>
      <span className="work-issue__number">#{issue.number}</span> {issue.title}
    </>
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
  const stage = (each: Related) => (each.status === undefined ? undefined : t(`stage.${each.status}`));
  const linked = (each: Related, relation: string) => (
    <Row
      key={`${relation}:${each.id}`}
      title={<Name issue={each} />}
      detail={relation}
      value={stage(each)}
      link={<AppLink route="issue" params={{ workspaceId, issueSeq: String(each.number) }} />}
    />
  );
  const empty =
    issue.parent === null &&
    issue.subIssues.length === 0 &&
    issue.blockedBy.length === 0 &&
    issue.blocks.length === 0 &&
    issue.pullRequests.length === 0 &&
    issue.debates.length === 0;

  return (
    <Part label={t("relations.title")}>
      <Group>
        {empty && <Row kind="property" className="work-issue__quiet" title={t("relations.none")} />}
        {issue.parent !== null && linked(issue.parent, t("relations.parent"))}
        {issue.subIssues.map((sub) => linked(sub, t("relations.sub")))}
        {/* A blocker can be taken off, so its row holds a button and its title is the link. */}
        {issue.blockedBy.map((each) => (
          <Row
            key={`blocker:${each.id}`}
            title={
              <AppLink
                className="work-issue__link"
                route="issue"
                params={{ workspaceId, issueSeq: String(each.number) }}
              >
                <Name issue={each} />
              </AppLink>
            }
            detail={t("relations.blockedBy")}
            value={stage(each)}
            trailing={
              <Button
                size="sm"
                variant="ghost"
                icon={<X size={14} />}
                aria-label={t("relations.unblock", { number: each.number })}
                loading={unblock.isPending && unblock.variables?.blockerId === each.id}
                onClick={() => unblock.mutate({ workspaceId, issueId: issue.id, blockerId: each.id })}
              />
            }
          />
        ))}
        {issue.blocks.map((each) => linked(each, t("relations.blocks")))}
        {issue.pullRequests.map((address) => {
          const href = safeHref(address);
          return (
            <Row
              key={`pr:${address}`}
              title={address}
              detail={t("relations.pullRequest")}
              {...(href !== undefined && {
                link: <OutLink href={href} />,
              })}
            />
          );
        })}
        {issue.debates.map((debate) => (
          <Row
            key={`debate:${debate.id}`}
            title={debate.title}
            detail={t("relations.debate")}
            link={<AppLink route="debate" params={{ workspaceId, debateId: debate.id }} />}
          />
        ))}
        <GroupActions className="work-relations__actions">
          {candidates.length > 0 && (
            <span className="work-relations__add">
              <Select
                size="sm"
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
                variant="quiet"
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
            </span>
          )}
          <Button variant="quiet" icon={<Plus size={14} />} onClick={() => setCreating(true)}>
            {t("relations.addSub")}
          </Button>
        </GroupActions>
      </Group>
      {creating && (
        <NewIssueDialog
          workspaceId={workspaceId}
          columns={columns}
          actors={actors}
          parent={{ id: issue.id, number: issue.number, title: issue.title }}
          onClose={() => setCreating(false)}
        />
      )}
    </Part>
  );
}
