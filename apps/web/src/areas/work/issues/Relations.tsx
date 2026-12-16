// What a task is tied to: inline subtasks (ordered by subtaskPosition, quick-created inheriting the
// parent's project and channel, toggleable done/undone or opened), bidirectional dependencies
// (`Blocked by` with add/remove and `Blocks` with navigable links), plus parent, pull requests and debates.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Issue, IssueColumn, IssueRef } from "@vanr/contract";
import { Button, Checkbox, Group, GroupActions, Input, Row, Select, SelectItem } from "@vanr/ui";
import { Plus, X } from "lucide-react";
import { type ComponentPropsWithoutRef, useMemo, useState } from "react";
import { AppLink } from "../../../app/navigation.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { safeHref } from "../RichText.tsx";
import { isClosed, Part, TITLE_MAX, useOutcome } from "./shared.tsx";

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
  canEdit,
}: {
  workspaceId: string;
  issue: Issue;
  columns: IssueColumn[];
  canEdit: boolean;
}) {
  const t = useMessages("work");
  const outcome = useOutcome();
  const [subTitle, setSubTitle] = useState("");
  const projectId = issue.projectId ?? null;
  const all = useApiQuery(
    "listIssues",
    { workspaceId },
    { enabled: (!isClosed(issue.status) && canEdit) || issue.subIssues.length > 0 },
  );

  const refreshes = () => [
    { method: "getIssueBySeq" as const, args: { workspaceId, issueSeq: String(issue.number) } },
    { method: "getIssueActivity" as const, args: { workspaceId, issueId: issue.id } },
    { method: "listIssues" as const, args: { workspaceId } },
    ...(projectId !== null
      ? [
          { method: "getProject" as const, args: { workspaceId, projectId } },
          { method: "listProjects" as const, args: { workspaceId } },
        ]
      : []),
  ];

  const createSub = useApiMutation("createIssue", {
    invalidates: refreshes,
    onError: (error) => outcome.failed(error),
  });
  const toggleSub = useApiMutation("updateIssue", {
    invalidates: refreshes,
    onError: (error) => outcome.failed(error),
  });
  const block = useApiMutation("addIssueBlocker", {
    invalidates: refreshes,
    onError: (error) => outcome.failed(error),
  });
  const unblock = useApiMutation("removeIssueBlocker", {
    invalidates: refreshes,
    onError: (error) => outcome.failed(error),
  });

  // Sort subtasks by subtaskPosition ASC (nulls last), then sequence number ASC.
  const subPositions = useMemo(() => {
    const map = new Map<string, number | null>();
    for (const item of all.data ?? []) {
      map.set(item.id, item.subtaskPosition ?? null);
    }
    return map;
  }, [all.data]);

  const orderedSubIssues = useMemo(() => {
    return [...issue.subIssues].sort((a, b) => {
      const ap = subPositions.get(a.id) ?? null;
      const bp = subPositions.get(b.id) ?? null;
      if (ap !== null && bp !== null && ap !== bp) return ap - bp;
      if (ap !== null && bp === null) return -1;
      if (ap === null && bp !== null) return 1;
      return a.number - b.number;
    });
  }, [issue.subIssues, subPositions]);

  const nextSubPosition = useMemo(() => {
    let max = -1024;
    for (const sub of issue.subIssues) {
      const pos = subPositions.get(sub.id);
      if (typeof pos === "number" && pos > max) max = pos;
    }
    return max < 0 ? issue.subIssues.length * 1024 : max + 1024;
  }, [issue.subIssues, subPositions]);

  const doneColumn = columns.find((col) => col.stage === "done");
  const todoColumn =
    columns.find((col) => col.stage === "todo") ?? columns.find((col) => !isClosed(col.stage));

  const taken = new Set([
    issue.id,
    ...issue.blockedBy.map((each) => each.id),
    ...issue.blocks.map((each) => each.id),
  ]);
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

  const submitSubtask = () => {
    const trimmed = subTitle.trim();
    if (trimmed === "" || createSub.isPending || !canEdit) return;
    createSub.mutate(
      {
        workspaceId,
        body: {
          title: trimmed,
          parentId: issue.id,
          ...(issue.projectId !== undefined && { projectId: issue.projectId }),
          ...(issue.channelId !== null && { channelId: issue.channelId }),
          subtaskPosition: nextSubPosition,
        },
      },
      {
        onSuccess: (created) => {
          setSubTitle("");
          outcome.done(t("new.created", { number: created.number }));
        },
      },
    );
  };

  const empty =
    issue.parent === null &&
    orderedSubIssues.length === 0 &&
    issue.blockedBy.length === 0 &&
    issue.blocks.length === 0 &&
    issue.pullRequests.length === 0 &&
    issue.debates.length === 0;

  return (
    <Part label={t("relations.title")}>
      <Group>
        {empty && <Row kind="property" className="work-issue__quiet" title={t("relations.none")} />}
        {issue.parent !== null && linked(issue.parent, t("relations.parent"))}

        {orderedSubIssues.map((sub) => {
          const isDone = sub.status === "done";
          const target = isDone ? todoColumn : doneColumn;
          const subBusy = toggleSub.isPending && toggleSub.variables?.issueId === sub.id;
          return (
            <Row
              key={`sub:${sub.id}`}
              className={isDone ? "work-relations__sub is-done" : "work-relations__sub"}
              leading={
                <Checkbox
                  label={
                    <span className="vr-visually-hidden">
                      {t("relations.subDone", { number: sub.number, title: sub.title })}
                    </span>
                  }
                  checked={isDone}
                  disabled={!canEdit || target === undefined || subBusy}
                  onCheckedChange={() => {
                    if (target !== undefined) {
                      toggleSub.mutate({ workspaceId, issueId: sub.id, body: { columnId: target.id } });
                    }
                  }}
                />
              }
              title={
                <AppLink
                  className="work-issue__link"
                  route="issue"
                  params={{ workspaceId, issueSeq: String(sub.number) }}
                >
                  <Name issue={sub} />
                </AppLink>
              }
              detail={t("relations.sub")}
              value={stage(sub)}
            />
          );
        })}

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
              canEdit ? (
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<X size={14} />}
                  aria-label={t("relations.unblock", { number: each.number })}
                  loading={unblock.isPending && unblock.variables?.blockerId === each.id}
                  onClick={() => unblock.mutate({ workspaceId, issueId: issue.id, blockerId: each.id })}
                />
              ) : undefined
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

        {canEdit && (
          <GroupActions className="work-relations__actions">
            <form
              className="work-relations__sub-form"
              onSubmit={(event) => {
                event.preventDefault();
                submitSubtask();
              }}
            >
              <Input
                size="sm"
                className="work-relations__sub-input"
                aria-label={t("relations.newSubTitle")}
                placeholder={t("relations.newSubPlaceholder")}
                value={subTitle}
                maxLength={TITLE_MAX}
                disabled={createSub.isPending}
                onChange={(event) => setSubTitle(event.target.value)}
              />
              <Button
                type="submit"
                size="sm"
                variant="quiet"
                icon={<Plus size={14} />}
                disabled={subTitle.trim() === ""}
                loading={createSub.isPending}
              >
                {t("relations.addSub")}
              </Button>
            </form>
            {!isClosed(issue.status) && candidates.length > 0 && (
              <span className="work-relations__add">
                {/* Picking an issue adds it: the picker empties again for the next one. */}
                <Select
                  size="sm"
                  value=""
                  disabled={block.isPending}
                  onValueChange={(issueId) =>
                    issueId !== "" && block.mutate({ workspaceId, issueId: issue.id, body: { issueId } })
                  }
                  aria-label={t("relations.addBlocker")}
                  placeholder={t("relations.addBlocker")}
                >
                  {candidates.map((each) => (
                    <SelectItem key={each.id} value={each.id}>
                      {`#${each.number} ${each.title}`}
                    </SelectItem>
                  ))}
                </Select>
              </span>
            )}
          </GroupActions>
        )}
      </Group>
    </Part>
  );
}
