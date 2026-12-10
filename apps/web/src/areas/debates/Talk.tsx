// What was said, a group per round, and the person's part in it. On their turn they give an answer, how
// sure they are and their argument, or skip the round; otherwise they may comment, which never counts as
// a position. The page offers neither once the debate has closed or while its synthesis is being written.
import { isApiError } from "@vanr/client";
import type { DebateDetail, DebateEvidenceCheck, DebatePost } from "@vanr/contract";
import { Button, Field, Group, GroupActions, Input, Row, Select, SelectItem, Textarea } from "@vanr/ui";
import { useState } from "react";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { useSpeaker } from "./Positions.tsx";
import { SeatFace, TextRow } from "./parts.tsx";
import { type Directory, debateKeys, useDebateOutcome, useLatchedMutation, useMe } from "./shared.tsx";

/** The server's limits on a post. */
export const POST_MAX = 20_000;
export const ANSWER_MAX = 200;
const CONFIDENCES = [20, 40, 60, 80, 100] as const;
const NO_CONFIDENCE = "none";

export function Talk({ directory, posts }: { directory: Directory; posts: DebatePost[] }) {
  const t = useMessages("debates");
  const rounds = [...new Set(posts.map((post) => post.round))].sort((a, b) => a - b);
  if (rounds.length === 0) return null;
  return (
    <section className="debate-talk" aria-label={t("talk.title")}>
      {rounds.map((round) => (
        <Group
          key={round}
          className="debate-posts"
          label={round === 0 ? t("pos.opening") : t("pos.round", { round })}
        >
          {posts
            .filter((post) => post.round === round)
            .map((post) => (
              <Post key={post.id} post={post} directory={directory} />
            ))}
        </Group>
      ))}
    </section>
  );
}

/** Who spoke: their face, or the letter an agent or a sector speaks under while the debate is blind. */
function Face({ post, directory }: { post: DebatePost; directory: Directory }) {
  if (post.author === null)
    return (
      <span className="debate-post__letter" aria-hidden="true">
        {post.pseudonym ?? "?"}
      </span>
    );
  return <SeatFace seat={post.author} directory={directory} />;
}

function Post({ post, directory }: { post: DebatePost; directory: Directory }) {
  const t = useMessages("debates");
  const when = useRelativeTime();
  const speaker = useSpeaker(directory);
  const claim = post.claimData;
  const kind =
    post.kind === "comment" || post.kind === "out_of_budget" || post.kind === "free" || post.kind === "check"
      ? t(`talk.kind.${post.kind}`)
      : null;
  return (
    <article
      id={`debate-post-${post.id}`}
      className="debate-post"
      data-kind={post.kind}
      aria-label={speaker(post)}
    >
      <Face post={post} directory={directory} />
      <div className="debate-post__main">
        <header className="debate-post__head">
          <strong>{speaker(post)}</strong>
          {kind !== null && <span>{kind}</span>}
          {claim !== null && (
            <span className="debate-post__answer">{t("talk.answer", { answer: claim.answer })}</span>
          )}
          <span className="debate-post__when">{when(post.createdAt)}</span>
        </header>
        {post.replyTo !== null && <p className="debate-post__reply">{t("talk.reply")}</p>}
        <p className="debate-post__body">
          {post.kind === "out_of_budget" ? t("talk.outOfBudget") : post.body}
        </p>
        {post.kind === "check" && <Checks post={post} />}
        {claim !== null && claim.evidence.length > 0 && (
          <div className="debate-post__evidence">
            <span>{t("talk.evidence")}</span>
            <ul>
              {claim.evidence.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </article>
  );
}

function checksOf(post: DebatePost): DebateEvidenceCheck[] {
  const raw = post.meta.checks;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((c): DebateEvidenceCheck[] => {
    if (typeof c !== "object" || c === null) return [];
    const { participant, claim, verdict, source } = c as Record<string, unknown>;
    if (typeof participant !== "string" || typeof claim !== "string") return [];
    if (verdict !== "supported" && verdict !== "refuted" && verdict !== "unverified") return [];
    return [{ participant, claim, verdict, source: typeof source === "string" ? source : "" }];
  });
}

function Checks({ post }: { post: DebatePost }) {
  const t = useMessages("debates");
  const checks = checksOf(post);
  if (checks.length === 0) return null;
  return (
    <ul className="debate-checks">
      {checks.map((check) => (
        <li key={`${check.participant}:${check.claim}`} data-verdict={check.verdict}>
          <strong>{t(`talk.check.${check.verdict}`)}</strong>{" "}
          {t("talk.check.line", {
            participant: t("pos.letter", { letter: check.participant }),
            claim: check.claim,
          })}
          {check.source !== "" && (
            <span className="debate-checks__source">{t("talk.check.source", { source: check.source })}</span>
          )}
        </li>
      ))}
    </ul>
  );
}

export function Composer({ workspaceId, debate }: { workspaceId: string; debate: DebateDetail }) {
  const t = useMessages("debates");
  const me = useMe(workspaceId);
  const outcome = useDebateOutcome(workspaceId, debate.id);
  const myTurn = debate.waitingUserIds.includes(me.id);
  const [text, setText] = useState("");
  const [answer, setAnswer] = useState("");
  const [confidence, setConfidence] = useState<string>(NO_CONFIDENCE);
  const [notice, setNotice] = useState<string | null>(null);
  const keys = () => debateKeys(workspaceId, debate.id);
  const post = useLatchedMutation("createDebatePost", { invalidates: keys });
  const skip = useLatchedMutation("skipDebate", { invalidates: keys });
  const busy = post.isPending || skip.isPending;
  const fail = (error: unknown) => {
    // The turn moved on (another tab, the deadline): the draft stays, the debate shows as it is now.
    if (
      isApiError(error) &&
      (error.rawCode === "debate.turn_changed" || error.rawCode === "debate.out_of_turn")
    )
      setNotice(t("turn.changed"));
    outcome.failed(error);
  };
  const send = () => {
    const body = text.trim();
    if (body === "" || busy) return;
    setNotice(null);
    const sentAnswer = answer;
    const sentConfidence = confidence;
    post.fire(
      {
        workspaceId,
        debateId: debate.id,
        body: {
          body,
          ...(myTurn && answer.trim() !== "" && { answer: answer.trim() }),
          ...(myTurn && confidence !== NO_CONFIDENCE && { confidence: Number(confidence) / 100 }),
        },
      },
      {
        onSuccess: () => {
          // Only what was sent is cleared: anything typed while it was on its way stays.
          setText((current) => (current.trim() === body ? "" : current));
          setAnswer((current) => (current === sentAnswer ? "" : current));
          setConfidence((current) => (current === sentConfidence ? NO_CONFIDENCE : current));
          outcome.done(myTurn ? t("turn.sent") : t("comment.sent"));
        },
        onError: fail,
      },
    );
  };
  const answerField =
    debate.options.length > 0 ? (
      <Select
        aria-label={t("turn.answer")}
        value={answer}
        onValueChange={setAnswer}
        placeholder={t("turn.answer.pick")}
      >
        {debate.options.map((option) => (
          <SelectItem key={option} value={option}>
            {option}
          </SelectItem>
        ))}
      </Select>
    ) : (
      <Input
        aria-label={t("turn.answer")}
        value={answer}
        maxLength={ANSWER_MAX}
        onChange={(event) => setAnswer(event.target.value)}
      />
    );
  return (
    <form
      className="debate-composer"
      aria-label={myTurn ? t("turn.title") : t("comment.text")}
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
    >
      <Group label={myTurn ? t("turn.title") : undefined}>
        {myTurn && <TextRow tone="muted">{t("turn.body")}</TextRow>}
        {notice !== null && (
          <TextRow tone="danger" role="status">
            {notice}
          </TextRow>
        )}
        {myTurn && <Row kind="property" title={t("turn.answer")} value={answerField} />}
        {myTurn && (
          <Row
            kind="property"
            title={t("turn.confidence")}
            value={
              <Select aria-label={t("turn.confidence")} value={confidence} onValueChange={setConfidence}>
                <SelectItem value={NO_CONFIDENCE}>{t("turn.confidence.none")}</SelectItem>
                {CONFIDENCES.map((value) => (
                  <SelectItem key={value} value={String(value)}>
                    {t("turn.confidence.value", { value })}
                  </SelectItem>
                ))}
              </Select>
            }
          />
        )}
        <div className="debate-field">
          <Field
            label={myTurn ? t("turn.text") : t("comment.text")}
            hint={myTurn ? undefined : t("comment.hint")}
          >
            <Textarea
              rows={4}
              value={text}
              maxLength={POST_MAX}
              onChange={(event) => setText(event.target.value)}
            />
          </Field>
        </div>
        <GroupActions>
          {myTurn && (
            <Button
              variant="quiet"
              loading={skip.isPending}
              disabled={busy}
              onClick={() =>
                skip.fire(
                  { workspaceId, debateId: debate.id },
                  { onSuccess: () => outcome.done(t("turn.skipped")), onError: fail },
                )
              }
            >
              {t("turn.skip")}
            </Button>
          )}
          <Button
            variant="primary"
            type="submit"
            disabled={text.trim() === "" || busy}
            loading={post.isPending}
          >
            {myTurn ? t("turn.send") : t("comment.send")}
          </Button>
        </GroupActions>
      </Group>
    </form>
  );
}
