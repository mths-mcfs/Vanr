// A new issue: its title, a Markdown description (kept as plain Markdown for human creation; only AI spec
// drafts split list lines into acceptance criteria), then one group of its settings: the column it starts in
// (never a finished one), its priority, the person it belongs to and whether the workspace's Principal Agent
// takes it, with the limit the agent works inside. The agent is offered only when the person may set it to
// work, because the server starts its session as soon as the issue is created. It can be born under another
// issue, or from a draft the AI wrote (with the sub-issues to create along with it).
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { DelegationLimit, IssueColumn, IssuePriority } from "@vanr/contract";
import {
  Button,
  Callout,
  Checkbox,
  Dialog,
  DialogContent,
  Field,
  Group,
  Input,
  Row,
  Select,
  SelectItem,
  SwitchRow,
  Textarea,
} from "@vanr/ui";
import { useEffect, useRef, useState } from "react";
import { useGo } from "../../../app/navigation.tsx";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { DelegationFields, parseSessionCap, SessionCap } from "./Delegation.tsx";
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
  useSeesUsage,
} from "./shared.tsx";

/** The one agent an issue is handed to. */
export type Principal = { id: string; name: string; handle: string };

/** The workspace's Principal Agent, while the signed-in person may set it to work; null otherwise. */
export function usePrincipal(workspaceId: string): Principal | null {
  const agents = useApiQuery("listAgents", { workspaceId });
  const agent = agents.data?.find((each) => each.isPrimary && each.archivedAt === null);
  return agent === undefined || !agent.reachable
    ? null
    : { id: agent.id, name: agent.name, handle: agent.handle };
}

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
  const principal = usePrincipal(workspaceId);
  const seesUsage = useSeesUsage(workspaceId);
  const open = columns.filter((column) => !isClosed(column.stage));
  const [title, setTitle] = useState(initial?.title ?? "");
  const [text, setText] = useState(initial?.text ?? "");
  const [subs, setSubs] = useState((initial?.subIssues ?? []).map((sub) => ({ ...sub, keep: true })));
  const [columnId, setColumnId] = useState(
    open.find((column) => column.stage === "todo")?.id ?? open[0]?.id ?? "",
  );
  const [assignee, setAssignee] = useState(NOBODY);
  const [handed, setHanded] = useState(false);
  const [delegation, setDelegation] = useState<DelegationLimit>({});
  const [sessionCapText, setSessionCapText] = useState("");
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

  // Only AI spec drafts split Markdown list lines into verification criteria; human descriptions keep lists intact.
  const aiDraft = initial !== undefined;
  const split = aiDraft ? splitCriteria(text) : { description: text.trim(), criteria: [] as string[] };
  const problem =
    aiDraft && split.criteria.length > CRITERIA_MAX
      ? t("new.tooManyCriteria", { max: CRITERIA_MAX })
      : aiDraft && split.criteria.some((criterion) => criterion.length > CRITERION_MAX)
        ? t("new.criterionTooLong", { max: CRITERION_MAX })
        : split.description.length > DESCRIPTION_MAX
          ? t("new.chars", { count: split.description.length, max: DESCRIPTION_MAX })
          : undefined;
  const showSessionCap = handed && principal !== null && seesUsage;
  useEffect(() => {
    if (!showSessionCap) setSessionCapText("");
  }, [showSessionCap]);
  const sessionCap = parseSessionCap(sessionCapText);
  const ready =
    title.trim() !== "" && problem === undefined && (!showSessionCap || sessionCap.valid) && !making;

  const submit = async () => {
    if (!ready) return;
    setMaking(true);
    try {
      const agent = handed && principal !== null ? ({ type: "agent", id: principal.id } as const) : null;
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
          ...(showSessionCap && sessionCap.value !== null && { sessionCapUsd: sessionCap.value }),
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
            // The count shows only near the limit, where it helps.
            {...(title.length >= TITLE_MAX * 0.8 && {
              hint: t("new.chars", { count: title.length, max: TITLE_MAX }),
            })}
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
              aiDraft
                ? split.criteria.length > 0
                  ? `${t("new.descriptionHint")} ${t("new.criteriaFound", { count: split.criteria.length })}`
                  : t("new.descriptionHint")
                : t("new.humanDescriptionHint")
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
          <Group className="work-form__group">
            <Row
              kind="property"
              title={t("new.column")}
              value={
                <Select
                  className="work-form__select"
                  aria-label={t("new.column")}
                  value={columnId}
                  disabled={locked}
                  onValueChange={setColumnId}
                >
                  {open.map((column) => (
                    <SelectItem key={column.id} value={column.id}>
                      {columnName(column)}
                    </SelectItem>
                  ))}
                </Select>
              }
            />
            <Row
              kind="property"
              title={t("new.priority")}
              value={
                <Select
                  className="work-form__select"
                  aria-label={t("new.priority")}
                  value={priority}
                  disabled={locked}
                  onValueChange={(value) =>
                    setPriority(PRIORITIES.find((level) => level === value) ?? "none")
                  }
                >
                  {PRIORITIES.map((level) => (
                    <SelectItem key={level} value={level}>
                      {t(`priority.${level}`)}
                    </SelectItem>
                  ))}
                </Select>
              }
            />
            <Row
              kind="property"
              title={t("new.assignee")}
              value={
                <Select
                  className="work-form__select"
                  aria-label={t("new.assignee")}
                  value={assignee}
                  disabled={locked}
                  onValueChange={setAssignee}
                >
                  <SelectItem value={NOBODY}>{t("nobody")}</SelectItem>
                  {actors.people.map((person) => (
                    <SelectItem key={person.id} value={person.id}>
                      {`${person.name} (@${person.handle})`}
                    </SelectItem>
                  ))}
                </Select>
              }
            />
            {principal !== null && (
              <SwitchRow
                title={t("new.handTo", { agent: principal.name })}
                checked={handed}
                disabled={locked}
                onCheckedChange={(next) => {
                  setHanded(next);
                  if (!next) setSessionCapText("");
                }}
              />
            )}
            {showSessionCap && (
              <SessionCap
                value={sessionCap.value}
                text={sessionCapText}
                busy={locked}
                onTextChange={setSessionCapText}
              />
            )}
          </Group>
          {handed && principal !== null && (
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
