// The cards an assignment puts in front of people: a decision to take, a review of a change, a result to
// accept, a command waiting for leave to run, and the answer to a suggestion. While one waits it is a group:
// its identity (what it is, and "waits for you" for who may answer), what it holds, and its actions. Once
// answered, a decision or a command is one quiet line; a review or a result stays as the identity group of
// what the agent made. Each card takes the workspace, the assignment and what the person may do on it (`act`:
// the owner and whoever decides; `comment`: whoever may weigh in); the server decides, these only hide. The
// chat mounts them under the messages that carry them.
import { isApiError } from "@vanr/client";
import { useApiMutation } from "@vanr/client/react";
import type {
  AssignmentCommand,
  AssignmentDecision,
  AssignmentReview,
  AssignmentSubmission,
} from "@vanr/contract";
import {
  Button,
  Checkbox,
  Field,
  Group,
  GroupActions,
  IdentityRow,
  Row,
  type RowValueTone,
  SwitchRow,
  Textarea,
  Tile,
} from "@vanr/ui";
import { Check, FileCheck, GitPullRequest, Split, SquareTerminal } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useMessages } from "../../../i18n/react.tsx";
import { assignmentKeys, REVIEW_NOTE_MAX, useAssignmentRefresh } from "../assignments/shared.tsx";
import { useOutcome } from "../issues/shared.tsx";
import { RichText, safeHref } from "../RichText.tsx";

/** What the person may do on the assignment a card belongs to. */
export type CardRights = { act: boolean; comment: boolean };
type CardBase = { workspaceId: string; assignmentId: string; rights: CardRights };

function useCardMutation<M extends Parameters<typeof useApiMutation>[0]>(method: M, base: CardBase) {
  const outcome = useOutcome();
  const refresh = useAssignmentRefresh(base.workspaceId, base.assignmentId);
  return useApiMutation(method, {
    invalidates: () => assignmentKeys(base.workspaceId, base.assignmentId),
    onError: (error) => {
      outcome.failed(error);
      // Someone else answered first: the card loads again and shows what they chose.
      if (isApiError(error) && error.status === 409) refresh();
    },
  });
}

/** The card's own element: the same one whether it waits or was answered, named after what it is. */
function Card({ label, children }: { label: string; children: ReactNode }) {
  return (
    <article aria-label={label} className="work-asg-card">
      {children}
    </article>
  );
}

/** What was done, in one quiet line. */
function QuietLine({ children }: { children: ReactNode }) {
  return (
    <div className="work-asg-card__line">
      <Check size={14} aria-hidden="true" className="work-asg-card__mark" />
      {children}
    </div>
  );
}

/** "waits for you" in the decision tone, for whoever may answer something still open. */
function useWaits(): (waits: boolean) => { value?: string; valueTone?: RowValueTone } {
  const t = useMessages("work");
  return (waits) => (waits ? { value: t("asg.state.waits"), valueTone: "decision" } : {});
}

export function DecisionCard({ decision, ...base }: CardBase & { decision: AssignmentDecision }) {
  const t = useMessages("work");
  const waits = useWaits();
  const choose = useCardMutation("chooseAssignmentDecision", base);
  const lean = useCardMutation("opinionAssignmentDecision", base);
  const open = decision.status !== "taken";
  const args = { workspaceId: base.workspaceId, assignmentId: base.assignmentId, decisionId: decision.id };
  const provisional = decision.status === "provisional" && decision.chosen !== null;
  return (
    <Card label={t("card.decision")}>
      {open ? (
        <Group>
          <IdentityRow
            tile={<Tile tone="ink" icon={Split} />}
            name={decision.question}
            nameAs="h3"
            {...(decision.why !== null && { description: decision.why })}
            {...(provisional
              ? { value: t("card.decision.provisional", { option: decision.chosen ?? "" }) }
              : waits(base.rights.act && decision.status === "pending"))}
          />
          {decision.impact !== null && (
            <Row kind="property" title={t("card.decision.impact")} value={decision.impact} />
          )}
          {decision.options.map((option) => (
            <Row
              key={option}
              kind="property"
              title={option}
              {...(option === decision.recommendation && { value: t("card.decision.recommended") })}
              trailing={
                base.rights.act ? (
                  <Button
                    size="sm"
                    variant={option === decision.recommendation ? "primary" : "quiet"}
                    aria-label={t("card.decision.choose", { option })}
                    loading={choose.isPending && choose.variables?.body.option === option}
                    disabled={choose.isPending}
                    onClick={() => choose.mutate({ ...args, body: { option } })}
                  >
                    {t("card.decision.pick")}
                  </Button>
                ) : base.rights.comment ? (
                  <Button
                    size="sm"
                    variant="quiet"
                    aria-label={t("card.decision.lean", { option })}
                    disabled={lean.isPending}
                    onClick={() => lean.mutate({ ...args, body: { option } })}
                  >
                    {t("card.decision.leanTo")}
                  </Button>
                ) : null
              }
            />
          ))}
        </Group>
      ) : (
        <QuietLine>
          <span>{t("card.decision.chosen", { option: decision.chosen ?? "" })}</span>
          <span className="work-asg-card__muted">{decision.question}</span>
        </QuietLine>
      )}
    </Card>
  );
}

export function ReviewCard({ review, ...base }: CardBase & { review: AssignmentReview }) {
  const t = useMessages("work");
  const waits = useWaits();
  const [note, setNote] = useState("");
  const decide = useCardMutation("runActionOnAssignmentReview", base);
  const href = review.prUrl === null ? undefined : safeHref(review.prUrl);
  const pending = review.status === "pending";
  const send = (action: "approve" | "changes") =>
    decide.mutate({
      workspaceId: base.workspaceId,
      assignmentId: base.assignmentId,
      reviewId: review.id,
      action,
      body: note.trim() === "" ? {} : { note: note.trim() },
    });
  return (
    <Card label={`${t("card.review")}: ${review.title}`}>
      <Group>
        <IdentityRow
          tile={<Tile tone="ink" icon={GitPullRequest} />}
          name={review.title}
          nameAs="h3"
          description={t("card.review.lead")}
          {...(pending
            ? waits(base.rights.act)
            : {
                value: t(review.status === "approved" ? "card.review.approved" : "card.review.changesAsked"),
              })}
        />
        <div className="work-asg-card__text">
          <RichText text={review.summary} />
          {review.note !== null && !pending && <p className="work-asg-card__muted">{review.note}</p>}
        </div>
        {href !== undefined && (
          <Row
            kind="property"
            title={t("card.review.pr")}
            link={<a href={href} target="_blank" rel="noopener noreferrer" />}
          />
        )}
        {pending && base.rights.act && (
          <>
            <div className="work-asg-card__field">
              <Field label={t("card.review.note")}>
                <Textarea
                  rows={2}
                  value={note}
                  maxLength={REVIEW_NOTE_MAX}
                  onChange={(event) => setNote(event.target.value)}
                />
              </Field>
            </div>
            <GroupActions>
              {/* Asking for changes says what to change: the server refuses it without a note. */}
              <Button
                variant="quiet"
                disabled={decide.isPending || note.trim() === ""}
                onClick={() => send("changes")}
              >
                {t("card.review.changes")}
              </Button>
              <Button variant="primary" loading={decide.isPending} onClick={() => send("approve")}>
                {t("card.review.approve")}
              </Button>
            </GroupActions>
          </>
        )}
      </Group>
    </Card>
  );
}

const SUBMISSION_STATE = {
  accepted: "card.submission.accepted",
  superseded: "card.submission.superseded",
  changes_requested: "card.submission.changesAskedShort",
} as const;

export function SubmissionCard({ submission, ...base }: CardBase & { submission: AssignmentSubmission }) {
  const t = useMessages("work");
  const waits = useWaits();
  const [toWiki, setToWiki] = useState(false);
  const [asking, setAsking] = useState(false);
  const [note, setNote] = useState("");
  const tick = useCardMutation("replaceAssignmentSubmissionChecklist", base);
  const accept = useCardMutation("acceptAssignmentSubmission", base);
  const change = useCardMutation("requestAssignmentSubmissionChanges", base);
  const args = {
    workspaceId: base.workspaceId,
    assignmentId: base.assignmentId,
    submissionId: submission.id,
  };
  const pending = submission.status === "pending";
  return (
    <Card label={t("card.submission")}>
      <Group>
        <IdentityRow
          tile={<Tile tone="ink" icon={FileCheck} />}
          name={t("card.submission.title")}
          nameAs="h3"
          {...(submission.status === "pending"
            ? waits(base.rights.act)
            : { value: t(SUBMISSION_STATE[submission.status]) })}
        />
        <div className="work-asg-card__text">
          <RichText text={submission.note} />
          {submission.status === "changes_requested" && submission.changesNote !== null && (
            <p className="work-asg-card__muted">
              {t("card.submission.changesAsked", { note: submission.changesNote })}
            </p>
          )}
        </div>
        {submission.checklist.map((item) => (
          <Row
            key={item.id}
            kind="property"
            title={
              <Checkbox
                label={item.text}
                checked={item.verifiedBy !== null}
                disabled={!pending || !base.rights.act || tick.isPending}
                onCheckedChange={(checked) =>
                  tick.mutate({ ...args, itemId: item.id, body: { checked: checked === true } })
                }
              />
            }
          />
        ))}
        {pending && base.rights.act && (
          <>
            <SwitchRow title={t("card.submission.wiki")} checked={toWiki} onCheckedChange={setToWiki} />
            {asking && (
              <div className="work-asg-card__field">
                <Field label={t("card.submission.changesNote")} required>
                  <Textarea
                    rows={2}
                    value={note}
                    maxLength={REVIEW_NOTE_MAX}
                    onChange={(event) => setNote(event.target.value)}
                  />
                </Field>
              </div>
            )}
            <GroupActions>
              <Button
                variant="quiet"
                disabled={change.isPending || (asking && note.trim() === "")}
                onClick={() =>
                  asking ? change.mutate({ ...args, body: { note: note.trim() } }) : setAsking(true)
                }
              >
                {t("card.submission.changes")}
              </Button>
              <Button
                variant="primary"
                loading={accept.isPending}
                onClick={() => accept.mutate({ ...args, body: { copyToWiki: toWiki } })}
              >
                {t("card.submission.accept")}
              </Button>
            </GroupActions>
          </>
        )}
      </Group>
    </Card>
  );
}

export function CommandCard({ command, ...base }: CardBase & { command: AssignmentCommand }) {
  const t = useMessages("work");
  const waits = useWaits();
  const decide = useCardMutation("decideAssignmentCommand", base);
  const retry = useCardMutation("retryAssignmentCommand", base);
  const args = { workspaceId: base.workspaceId, assignmentId: base.assignmentId, commandId: command.id };
  return (
    <Card label={t("card.command")}>
      {command.state === "pending" ? (
        <Group>
          <IdentityRow
            tile={<Tile tone="ink" icon={SquareTerminal} />}
            name={t("card.command")}
            nameAs="h3"
            description={t("card.command.lead")}
            {...waits(base.rights.act)}
          />
          <Row kind="property" title={<code className="work-code work-asg__code">{command.command}</code>} />
          {base.rights.act && (
            <GroupActions>
              <Button
                variant="quiet"
                disabled={decide.isPending}
                onClick={() => decide.mutate({ ...args, body: { decision: "deny" } })}
              >
                {t("card.command.deny")}
              </Button>
              <Button
                variant="quiet"
                disabled={decide.isPending}
                onClick={() => decide.mutate({ ...args, body: { decision: "always" } })}
              >
                {t("card.command.always")}
              </Button>
              <Button
                variant="primary"
                disabled={decide.isPending}
                onClick={() => decide.mutate({ ...args, body: { decision: "allow" } })}
              >
                {t("card.command.allow")}
              </Button>
            </GroupActions>
          )}
        </Group>
      ) : (
        <QuietLine>
          <span>{t(`card.command.${command.state}`)}</span>
          <code className="work-code work-asg__code">{command.command}</code>
          {command.state === "denied" && base.rights.act && (
            <Button
              size="sm"
              variant="quiet"
              loading={retry.isPending}
              onClick={() =>
                retry.mutate({
                  workspaceId: base.workspaceId,
                  assignmentId: base.assignmentId,
                  body: { jobId: command.jobId, commands: [command.command] },
                })
              }
            >
              {t("card.command.retry")}
            </Button>
          )}
        </QuietLine>
      )}
    </Card>
  );
}

/** The answer to a change an agent suggested in the conversation (the chat draws the suggestion itself). */
export function SuggestionActions(props: CardBase & { suggestionId: string }) {
  // One per suggestion: an answer given to one never shows on another the chat mounts in its place.
  return (
    <SuggestionAnswer key={`${props.workspaceId}/${props.assignmentId}/${props.suggestionId}`} {...props} />
  );
}

function SuggestionAnswer({ suggestionId, ...base }: CardBase & { suggestionId: string }) {
  const t = useMessages("work");
  const answer = useCardMutation("runActionOnAssignmentSuggestion", base);
  if (answer.data !== undefined)
    return (
      <QuietLine>
        <span>{t(`card.suggestion.${answer.data.status}`)}</span>
      </QuietLine>
    );
  if (!base.rights.act) return null;
  const send = (action: "accept" | "decline") =>
    answer.mutate({ workspaceId: base.workspaceId, assignmentId: base.assignmentId, suggestionId, action });
  return (
    <div className="work-asg-card__buttons">
      <Button size="sm" variant="quiet" disabled={answer.isPending} onClick={() => send("decline")}>
        {t("card.suggestion.decline")}
      </Button>
      <Button size="sm" variant="primary" disabled={answer.isPending} onClick={() => send("accept")}>
        {t("card.suggestion.accept")}
      </Button>
    </div>
  );
}
