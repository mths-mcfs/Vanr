// A new issue: its title, a description whose list lines become acceptance criteria, the column it
// starts in (never a finished one), its priority, the person it belongs to and the agent it is delegated
// to, with the limit the agent works inside. Only agents the person may talk to are offered, because the
// server starts the agent's session as soon as the issue is created. It can be born under another issue,
// or from a draft the AI wrote (with the sub-issues to create along with it).
import { useApiMutation } from "@vanr/client/react";
import type { DelegationLimit, IssueColumn, IssuePriority } from "@vanr/contract";
import {
  Button,
  Callout,
  Checkbox,
  Dialog,
  DialogContent,
  Field,
  Input,
  Select,
  SelectItem,
  Textarea,
} from "@vanr/ui";
import { useRef, useState } from "react";
import { useGo } from "../../../app/navigation.tsx";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { DelegationFields } from "./Delegation.tsx";
import { cleanDelegation } from "./rules.ts";
import {
  type Actors,
  CRITERIA_MAX,
  CRITERION_MAX,
  DESCRIPTION_MAX,
  isClosed,
  NOBODY,
  PRIORITIES,
  splitCriteria,
  TITLE_MAX,
  useColumnName,
  useOutcome,
} from "./shared.tsx";

type Draft = {
  title: string;
  text: string;
  subIssues?: { title: string; criteria: string[] }[];
  /** The conversation's channel: the issue (and its sub-issues) is born in it, and a private one stays private. */
  channelId?: string;
};

export function NewIssueDialog({
  workspaceId,
  columns,
  actors,
  parent,
  initial,
  openCreated = false,
  onClose,
}: {
  workspaceId: string;
  columns: IssueColumn[];
  actors: Actors;
  /** A sub-issue: it is born under this one. */
  parent?: { id: string; number: number; title: string };
  /** A draft (the spec the AI wrote): the title, the text with its criteria and the sub-issues to make. */
  initial?: Draft;
  /** Go to the issue once it is made. */
  openCreated?: boolean;
  onClose: () => void;
}) {
  const t = useMessages("work");
  const common = useMessages("common");
  const describe = useErrorMessage("work");
  const outcome = useOutcome();
  const go = useGo();
  const columnName = useColumnName();
  const open = columns.filter((column) => !isClosed(column.stage));
  const [title, setTitle] = useState(initial?.title ?? "");
  const [text, setText] = useState(initial?.text ?? "");
  const [subs, setSubs] = useState((initial?.subIssues ?? []).map((sub) => ({ ...sub, keep: true })));
  const [columnId, setColumnId] = useState(
    open.find((column) => column.stage === "todo")?.id ?? open[0]?.id ?? "",
  );
  const [assignee, setAssignee] = useState(NOBODY);
  const [delegate, setDelegate] = useState(NOBODY);
  const [delegation, setDelegation] = useState<DelegationLimit>({});
  const [priority, setPriority] = useState<IssuePriority>("none");
  const [making, setMaking] = useState(false);
  // What a try already made: sending again after a sub-issue failed doesn't make the issue (or a sub) twice.
  const made = useRef<{ id: string; number: number } | null>(null);
  const madeSubs = useRef(new Set<number>());
  // Once the issue is made its fields lock: sending again only makes the sub-issues left, never edits it.
  const [madeNumber, setMadeNumber] = useState<number | null>(null);
  // Sending locks them too: what is being made is what was sent.
  const locked = madeNumber !== null || making;
  const channel = initial?.channelId === undefined ? {} : { channelId: initial.channelId };
  const create = useApiMutation("createIssue", {
    invalidates: () => [
      { method: "listIssues", args: { workspaceId } },
      ...(parent === undefined ? [] : [{ method: "getIssueBySeq" as const, args: { workspaceId } }]),
    ],
  });

  const split = splitCriteria(text);
  const problem =
    split.criteria.length > CRITERIA_MAX
      ? t("new.tooManyCriteria", { max: CRITERIA_MAX })
      : split.criteria.some((criterion) => criterion.length > CRITERION_MAX)
        ? t("new.criterionTooLong", { max: CRITERION_MAX })
        : split.description.length > DESCRIPTION_MAX
          ? t("new.chars", { count: split.description.length, max: DESCRIPTION_MAX })
          : undefined;
  const ready = title.trim() !== "" && problem === undefined && !making;

  const submit = async () => {
    if (!ready) return;
    setMaking(true);
    try {
      const agent = delegate === NOBODY ? null : ({ type: "agent", id: delegate } as const);
      made.current ??= await create.mutateAsync({
        workspaceId,
        body: {
          title: title.trim(),
          ...(split.description !== "" && { description: split.description }),
          ...(split.criteria.length > 0 && { criteria: split.criteria }),
          ...(columnId !== "" && { columnId }),
          ...(priority !== "none" && { priority }),
          assignee: assignee === NOBODY ? null : { type: "person", id: assignee },
          delegate: agent,
          delegation: agent === null ? null : cleanDelegation(delegation),
          ...(parent !== undefined && { parentId: parent.id }),
          ...channel,
        },
      });
      const issue = made.current;
      setMadeNumber(issue.number);
      for (const [at, sub] of subs.entries()) {
        if (!sub.keep || madeSubs.current.has(at)) continue;
        await create.mutateAsync({
          workspaceId,
          body: { title: sub.title, criteria: sub.criteria, parentId: issue.id, ...channel },
        });
        madeSubs.current.add(at);
      }
      outcome.done(t("new.created", { number: issue.number }));
      onClose();
      if (openCreated) await go("issue", { workspaceId, issueSeq: String(issue.number) });
    } catch {
      // The error shows in the dialog, from the mutation.
    } finally {
      setMaking(false);
    }
  };

  return (
    // While sending, the dialog stays: closing it would leave the rest being made out of sight.
    <Dialog open onOpenChange={(next) => !next && !making && onClose()}>
      <DialogContent
        size="lg"
        title={parent === undefined ? t("new.title") : t("new.subTitle", { number: parent.number })}
        {...(parent !== undefined && {
          description: t("new.subOf", { number: parent.number, title: parent.title }),
        })}
        closeLabel={common("action.close")}
        footer={
          <>
            <Button variant="ghost" disabled={making} onClick={onClose}>
              {common("action.cancel")}
            </Button>
            <Button variant="primary" type="submit" form="work-new-issue" disabled={!ready} loading={making}>
              {t("new.submit")}
            </Button>
          </>
        }
      >
        <form
          id="work-new-issue"
          className="work-form"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <Field
            label={t("new.issueTitle")}
            required
            hint={t("new.chars", { count: title.length, max: TITLE_MAX })}
          >
            <Input
              value={title}
              maxLength={TITLE_MAX}
              disabled={locked}
              autoFocus
              onChange={(event) => setTitle(event.target.value)}
            />
          </Field>
          <Field
            label={t("new.description")}
            hint={
              split.criteria.length > 0
                ? `${t("new.descriptionHint")} ${t("new.criteriaFound", { count: split.criteria.length })}`
                : t("new.descriptionHint")
            }
            {...(problem !== undefined && { error: problem })}
          >
            <Textarea
              rows={7}
              value={text}
              disabled={locked}
              onChange={(event) => setText(event.target.value)}
            />
          </Field>
          {subs.length > 0 && (
            <fieldset className="work-form__subs">
              <legend className="page__heading">{t("new.subIssues")}</legend>
              {subs.map((sub, at) => (
                <Checkbox
                  // biome-ignore lint/suspicious/noArrayIndexKey: the draft's sub-issues have no ids yet
                  key={at}
                  label={`${sub.title} · ${t("new.subCriteria", { count: sub.criteria.length })}`}
                  checked={sub.keep}
                  // Locked while sending, and once made: sending again only makes the ones left.
                  disabled={making || madeSubs.current.has(at)}
                  onCheckedChange={(keep) =>
                    setSubs(
                      subs.map((each, index) => (index === at ? { ...each, keep: keep === true } : each)),
                    )
                  }
                />
              ))}
            </fieldset>
          )}
          <div className="work-form__row">
            <Field label={t("new.column")}>
              <Select value={columnId} disabled={locked} onValueChange={setColumnId}>
                {open.map((column) => (
                  <SelectItem key={column.id} value={column.id}>
                    {columnName(column)}
                  </SelectItem>
                ))}
              </Select>
            </Field>
            <Field label={t("new.priority")}>
              <Select
                value={priority}
                disabled={locked}
                onValueChange={(value) => setPriority(PRIORITIES.find((level) => level === value) ?? "none")}
              >
                {PRIORITIES.map((level) => (
                  <SelectItem key={level} value={level}>
                    {t(`priority.${level}`)}
                  </SelectItem>
                ))}
              </Select>
            </Field>
          </div>
          <div className="work-form__row">
            <Field label={t("new.assignee")} hint={t("new.assigneeHint")}>
              <Select value={assignee} disabled={locked} onValueChange={setAssignee}>
                <SelectItem value={NOBODY}>{t("nobody")}</SelectItem>
                {actors.people.map((person) => (
                  <SelectItem key={person.id} value={person.id}>
                    {`${person.name} (@${person.handle})`}
                  </SelectItem>
                ))}
              </Select>
            </Field>
            <Field label={t("new.delegate")} hint={t("new.delegateHint")}>
              <Select value={delegate} disabled={locked} onValueChange={setDelegate}>
                <SelectItem value={NOBODY}>{t("issue.noAgent")}</SelectItem>
                {actors.reachable.map((agent) => (
                  <SelectItem key={agent.id} value={agent.id}>
                    {`${agent.name} (@${agent.handle})`}
                  </SelectItem>
                ))}
              </Select>
            </Field>
          </div>
          {delegate !== NOBODY && (
            <DelegationFields value={delegation} disabled={locked} onChange={setDelegation} />
          )}
          {madeNumber !== null && (
            <Callout tone="info">{t("new.parentMade", { number: madeNumber })}</Callout>
          )}
          {create.isError && (
            <Callout tone="danger" role="alert">
              {describe(create.error)}
            </Callout>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}
