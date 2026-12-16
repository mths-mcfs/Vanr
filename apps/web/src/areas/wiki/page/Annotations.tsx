// A page's comments and proposals. A comment holds the passage it was made on (shown as a quote, or as
// gone when the passage left the published text) and its replies; who started a thread or may edit
// the page resolves it, who wrote a comment or an admin deletes it. A proposal is a set of changes an
// agent suggested: each one is accepted or rejected on its own by whoever may edit the page, and an
// accepted change lands on the published text as a new version. The same decision is offered beside the
// page and by the passage itself (`ProposedChangeCard`): `useReview` holds the one way to make it.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { WikiAnchor, WikiComment, WikiHunk, WikiPage, WikiProposal } from "@vanr/contract";
import { can } from "@vanr/contract";
import { Button, Callout, Icon, Textarea } from "@vanr/ui";
import { Check, MessageSquare, RotateCcw, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useRelativeTime } from "../../../i18n/relative-time.tsx";
import type { Proposed } from "../editor/proposals.ts";
import { ActorFace, useActorName, useRole } from "../shared.tsx";

const COMMENT_MAX = 10_000;

type Props = {
  workspaceId: string;
  page: WikiPage;
  /** A passage picked in the editor, waiting for its comment. */
  draft: WikiAnchor | null;
  onDraftDone: () => void;
  review: Review;
  /** Thread currently highlighted/selected alongside its inline passage. */
  activeCommentId?: string | null;
  /** Increments on inline highlight click so the matching thread scrolls into view and takes focus. */
  focusSeq?: number;
  /** Called when a person clicks an anchored comment quote to scroll to its passage in the document. */
  onSelectComment?: (commentId: string) => void;
};

function Composer({
  label,
  submit,
  busy,
  value,
  onChange,
  onSubmit,
  onCancel,
}: {
  label: string;
  submit: string;
  busy: boolean;
  value?: string;
  onChange?: (next: string) => void;
  /**
   * Sends the text; `sent` empties the field, so a failed send keeps what was written. The field can't
   * be changed while its text is on the way, so nothing typed then is lost when the form closes.
   */
  onSubmit: (body: string, sent: () => void) => void;
  onCancel?: () => void;
}) {
  const t = useMessages("wiki");
  const [localBody, setLocalBody] = useState("");
  const body = value ?? localBody;
  const setBody = onChange ?? setLocalBody;
  // This form's text is the one on its way (`busy` is the page's, shared by every form).
  const [sending, setSending] = useState(false);
  useEffect(() => {
    if (!busy) setSending(false);
  }, [busy]);
  return (
    <form
      className="wiki-notes__composer"
      onSubmit={(event) => {
        event.preventDefault();
        const text = body.trim();
        if (text === "") return;
        setSending(true);
        onSubmit(text, () => setBody(""));
      }}
    >
      <Textarea
        aria-label={label}
        rows={3}
        value={body}
        maxLength={COMMENT_MAX}
        readOnly={busy && sending}
        onChange={(event) => setBody(event.target.value)}
      />
      <div className="wiki-notes__actions">
        {onCancel !== undefined && (
          <Button size="sm" variant="quiet" onClick={onCancel}>
            {t("comments.cancel")}
          </Button>
        )}
        <Button size="sm" variant="primary" type="submit" loading={busy} disabled={body.trim() === ""}>
          {submit}
        </Button>
      </div>
    </form>
  );
}

export type Decided = { page: WikiPage; applied: number; rejected: number; stale: number };

/**
 * A page's comments and proposals, and the decision on a proposal. `enabled`: the person still reads the
 * page. `onDecided` tells how a decision ended: the changes saved into the page, the ones rejected, and
 * the stale ones.
 */
export function useReview(
  { workspaceId, pageId, enabled }: { workspaceId: string; pageId: string; enabled: boolean },
  onDecided: (decided: Decided) => void,
) {
  const args = { workspaceId, pageId };
  const notes = useApiQuery("getWikiPageAnnotations", args, { enabled });
  const refetch = [{ method: "getWikiPageAnnotations" as const, args }];
  // The last write's failure: a later one that succeeds clears it.
  const [failure, setFailure] = useState<unknown>(null);
  // A proposal whose accepted change no longer applied stays in view with that said, so the person sees
  // why nothing was saved; it goes with the page.
  const [stale, setStale] = useState<ReadonlySet<string>>(new Set());
  const decision = useApiMutation("decideWikiAnnotation", {
    invalidates: () => refetch,
    onError: setFailure,
    onSuccess: (decision, input) => {
      setFailure(null);
      const asked = new Set(input.body.decisions.map((each) => each.hunkId));
      const decided = decision.proposal.hunks.filter((hunk) => asked.has(hunk.id));
      const count = (status: WikiHunk["status"]) => decided.filter((hunk) => hunk.status === status).length;
      if (count("stale") > 0) setStale((now) => new Set([...now, decision.proposal.id]));
      onDecided({
        page: decision.page,
        applied: count("accepted"),
        rejected: count("rejected"),
        stale: count("stale"),
      });
    },
  });
  const decide = (proposal: WikiProposal, hunks: readonly WikiHunk[], accept: boolean) =>
    decision.mutate({
      workspaceId,
      annotationId: proposal.id,
      body: { decisions: hunks.map((hunk) => ({ hunkId: hunk.id, accept })) },
    });
  /** Why the last decision failed, for the change it was on. */
  const failed = (proposal: WikiProposal, hunk: WikiHunk): unknown =>
    decision.variables?.annotationId === proposal.id &&
    decision.variables.body.decisions.some((each) => each.hunkId === hunk.id)
      ? decision.error
      : null;
  return { notes, refetch, failure, setFailure, stale, decide, deciding: decision.isPending, failed };
}

export type Review = ReturnType<typeof useReview>;

const keyOf = (proposal: WikiProposal, hunk: WikiHunk) => `${proposal.id}/${hunk.id}`;

/** The changes still waiting, for the editor to show by their passages in the published text. */
export function useProposed(review: Review, body: string): Proposed {
  const proposals = review.notes.data?.proposals;
  return useMemo(
    () => ({
      body,
      changes: (proposals ?? []).flatMap((proposal) =>
        proposal.hunks
          .filter((hunk) => hunk.status === "pending")
          .map((hunk) => ({ key: keyOf(proposal, hunk), oldStr: hunk.oldStr, newStr: hunk.newStr })),
      ),
    }),
    [body, proposals],
  );
}

function HunkActions({ review, proposal, hunk }: { review: Review; proposal: WikiProposal; hunk: WikiHunk }) {
  const t = useMessages("wiki");
  return (
    <div className="wiki-notes__actions">
      <Button
        size="sm"
        variant="ghost"
        icon={<Icon icon={X} />}
        loading={review.deciding}
        onClick={() => review.decide(proposal, [hunk], false)}
      >
        {t("proposals.reject")}
      </Button>
      <Button
        size="sm"
        // One change is the whole proposal: accepting it is what the card is for.
        variant={proposal.hunks.length === 1 ? "primary" : "quiet"}
        icon={<Icon icon={Check} />}
        loading={review.deciding}
        onClick={() => review.decide(proposal, [hunk], true)}
      >
        {t("proposals.accept")}
      </Button>
    </div>
  );
}

/**
 * A change by its passage, in the page's text: who proposes it and what the passage would become. The new
 * text is shown as it is written, so nothing it names (an image, a diagram) loads before someone accepts it.
 * The text by it says what it replaces, unless the draft has changed there: then the card does.
 */
export function ProposedChangeCard({
  workspaceId,
  review,
  change,
  edited,
  editable,
}: {
  workspaceId: string;
  review: Review;
  /** The change's key in `useProposed`. */
  change: string;
  /** The draft no longer has the published passage here. */
  edited: boolean;
  editable: boolean;
}) {
  const t = useMessages("wiki");
  const describe = useErrorMessage("wiki");
  const name = useActorName(workspaceId);
  for (const proposal of review.notes.data?.proposals ?? []) {
    const hunk = proposal.hunks.find((each) => keyOf(proposal, each) === change);
    if (hunk === undefined) continue;
    const by = t("proposals.by", { who: name(proposal.author) });
    const failure = review.failed(proposal, hunk);
    return (
      <section className="wiki-proposed" aria-label={by}>
        <p className="wiki-proposed__who">
          <ActorFace actor={proposal.author} name={name(proposal.author)} />
          {by}
        </p>
        {edited && (
          <>
            <p className="wiki-proposed__who">{t("proposals.published")}</p>
            <del className="wiki-notes__old">{hunk.oldStr}</del>
            {hunk.newStr !== "" && <p className="wiki-proposed__who">{t("proposals.replacement")}</p>}
          </>
        )}
        {hunk.newStr === "" ? (
          <p className="wiki-proposed__who">{t("proposals.removes")}</p>
        ) : (
          <ins className="wiki-notes__new">
            {!edited && <span className="vr-visually-hidden">{t("history.added")}</span>}
            {hunk.newStr}
          </ins>
        )}
        {/* Announced beside the page, where every failed write is said; here it is read by its change. */}
        {failure !== null && <Callout tone="danger">{describe(failure)}</Callout>}
        {editable && <HunkActions review={review} proposal={proposal} hunk={hunk} />}
      </section>
    );
  }
  return null;
}

export function Annotations({
  workspaceId,
  page,
  draft,
  onDraftDone,
  review,
  activeCommentId = null,
  focusSeq = 0,
  onSelectComment,
}: Props) {
  const t = useMessages("wiki");
  const common = useMessages("common");
  const describe = useErrorMessage("wiki");
  const when = useRelativeTime();
  const name = useActorName(workspaceId);
  const { role, userId } = useRole(workspaceId);
  const { notes, refetch, failure, setFailure, stale } = review;
  const settled = { onError: setFailure, onSuccess: () => setFailure(null) };
  const comment = useApiMutation("createWikiPageComment", { invalidates: () => refetch, ...settled });
  const draftNow = useRef(draft);
  draftNow.current = draft;
  const resolve = useApiMutation("resolveWikiAnnotation", { invalidates: () => refetch, ...settled });
  const reopen = useApiMutation("reopenWikiAnnotation", { invalidates: () => refetch, ...settled });
  const remove = useApiMutation("deleteWikiAnnotation", { invalidates: () => refetch, ...settled });
  const [replying, setReplying] = useState<string | null>(null);
  const [replyDrafts, setReplyDrafts] = useState<Readonly<Record<string, string>>>({});
  const threadRefs = useRef(new Map<string, HTMLLIElement>());
  const focusedSeqRef = useRef(0);
  const setReplyDraft = (threadId: string, next: string) =>
    setReplyDrafts((prev) => {
      if (next === "") {
        if (!(threadId in prev)) return prev;
        const { [threadId]: _, ...rest } = prev;
        return rest;
      }
      return { ...prev, [threadId]: next };
    });

  const comments = notes.data?.comments ?? [];
  const threads = comments.filter((each) => each.parentId === null);
  const threadIds = new Set(threads.map((each) => each.id));
  const lostDrafts =
    notes.data === undefined
      ? []
      : Object.entries(replyDrafts).filter(
          ([threadId, text]) => text.trim() !== "" && !threadIds.has(threadId),
        );
  const repliesOf = (root: WikiComment) => comments.filter((each) => each.parentId === root.id);
  const proposals = notes.data?.proposals ?? [];
  const pending = proposals.filter((proposal) => proposal.status === "pending");
  const shown = proposals.filter((proposal) => proposal.status === "pending" || stale.has(proposal.id));
  const mine = (each: WikiComment) => each.author.type === "person" && each.author.id === userId;

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-check once threads finish loading so an inline highlight click focuses the matching thread.
  useEffect(() => {
    if (activeCommentId === null || focusSeq === 0 || focusSeq === focusedSeqRef.current) return;
    const target = threadRefs.current.get(activeCommentId);
    if (target === undefined) return;
    focusedSeqRef.current = focusSeq;
    target.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
    target.focus();
  }, [activeCommentId, focusSeq, notes.data]);

  const commentView = (each: WikiComment) => (
    <div className="wiki-notes__comment">
      <p className="wiki-notes__who">
        <ActorFace actor={each.author} name={name(each.author)} />
        <strong>{name(each.author)}</strong> <time dateTime={each.createdAt}>{when(each.createdAt)}</time>
      </p>
      <p className="wiki-notes__body">{each.body}</p>
      {(mine(each) || can(role, "configure")) && (
        <Button
          size="sm"
          variant="ghost"
          icon={<Icon icon={Trash2} />}
          aria-label={t("comments.delete")}
          loading={remove.isPending && remove.variables?.annotationId === each.id}
          onClick={() => remove.mutate({ workspaceId, annotationId: each.id })}
        />
      )}
    </div>
  );

  const proposalView = (proposal: WikiProposal) => {
    const open = proposal.hunks.filter((hunk) => hunk.status === "pending");
    return (
      <li key={proposal.id} className="wiki-notes__thread">
        <p className="wiki-notes__who">
          <ActorFace actor={proposal.author} name={name(proposal.author)} size="md" />
          <span className="wiki-notes__by">
            <strong>{t("proposals.by", { who: name(proposal.author) })}</strong>{" "}
            <time dateTime={proposal.createdAt}>{when(proposal.createdAt)}</time>
          </span>
        </p>
        {proposal.note !== "" && <p className="wiki-notes__body">{proposal.note}</p>}
        <ol className="wiki-notes__hunks" aria-label={t("proposals.changes")}>
          {proposal.hunks.map((hunk) => (
            <li key={hunk.id} className="wiki-notes__hunk">
              <del className="wiki-notes__old">
                <span className="vr-visually-hidden">{t("history.removed")}</span>
                {hunk.oldStr}
              </del>
              <ins className="wiki-notes__new">
                <span className="vr-visually-hidden">{t("history.added")}</span>
                {hunk.newStr}
              </ins>
              {hunk.status === "pending" && page.editable ? (
                <HunkActions review={review} proposal={proposal} hunk={hunk} />
              ) : (
                <span className="wiki-notes__state">{t(`proposals.state.${hunk.status}`)}</span>
              )}
            </li>
          ))}
        </ol>
        {page.editable && open.length > 1 && (
          <Button
            size="sm"
            variant="primary"
            loading={review.deciding}
            onClick={() => review.decide(proposal, open, true)}
          >
            {t("proposals.acceptAll")}
          </Button>
        )}
      </li>
    );
  };

  return (
    <>
      {shown.length > 0 && (
        <section className="wiki-notes__section" aria-labelledby="wiki-proposals">
          <h2 id="wiki-proposals" className="vr-group-label">
            {pending.length > 0 ? t("proposals.title", { count: pending.length }) : t("proposals.noneLeft")}
          </h2>
          <ul className="wiki-notes">{shown.map(proposalView)}</ul>
        </section>
      )}
      <section className="wiki-notes__section" aria-labelledby="wiki-comments">
        <h2 id="wiki-comments" className="vr-group-label">
          {t("comments.title", { count: threads.filter((each) => each.status === "open").length })}
        </h2>
        {failure !== null && (
          <Callout tone="danger" role="alert">
            {describe(failure)}
          </Callout>
        )}
        {lostDrafts.map(([threadId, text]) => (
          <Callout
            key={threadId}
            tone="warning"
            role="status"
            title={t("comments.deletedDraftTitle")}
            actions={
              <>
                <Button
                  size="sm"
                  variant="quiet"
                  onClick={() => {
                    void navigator.clipboard?.writeText(text).catch(() => undefined);
                  }}
                >
                  {t("comments.copyDraft")}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setReplyDraft(threadId, "");
                    setReplying((open) => (open === threadId ? null : open));
                  }}
                >
                  {t("comments.discardDraft")}
                </Button>
              </>
            }
          >
            <p className="wiki-notes__body">{text}</p>
          </Callout>
        ))}
        {draft !== null && (
          <div className="wiki-notes__thread" key={`${draft.position ?? ""}:${draft.quote}`}>
            <blockquote className="wiki-notes__quote">{draft.quote}</blockquote>
            <Composer
              label={t("comments.new")}
              submit={t("comments.send")}
              busy={comment.isPending}
              onCancel={onDraftDone}
              onSubmit={(body, sent) =>
                comment.mutate(
                  { workspaceId, pageId: page.slug, body: { body, anchor: draft } },
                  {
                    onSuccess: () => {
                      sent();
                      // Another passage picked meanwhile keeps its own comment open.
                      if (draftNow.current === draft) onDraftDone();
                    },
                  },
                )
              }
            />
          </div>
        )}
        {notes.data === undefined ? (
          notes.isError ? (
            <Callout
              tone="danger"
              role="alert"
              title={t("comments.failed")}
              actions={
                <Button size="sm" variant="quiet" onClick={() => void notes.refetch()}>
                  {common("action.retry")}
                </Button>
              }
            />
          ) : null
        ) : threads.length === 0 && draft === null ? (
          <p className="wiki-about__empty">{t("comments.empty")}</p>
        ) : (
          <ul className="wiki-notes" aria-label={t("comments.list")}>
            {threads.map((thread) => (
              <li
                key={thread.id}
                ref={(el) => {
                  if (el === null) threadRefs.current.delete(thread.id);
                  else threadRefs.current.set(thread.id, el);
                }}
                tabIndex={-1}
                className="wiki-notes__thread"
                data-annotation-id={thread.id}
                data-selected={activeCommentId === thread.id || undefined}
                data-resolved={thread.status === "resolved" || undefined}
              >
                {thread.anchor !== null && (
                  <blockquote
                    className="wiki-notes__quote"
                    data-orphan={thread.anchorState === "orphan" || undefined}
                  >
                    {onSelectComment !== undefined &&
                    thread.status === "open" &&
                    thread.anchorState !== "orphan" ? (
                      <button
                        type="button"
                        className="wiki-notes__quote-btn"
                        onClick={() => onSelectComment(thread.id)}
                      >
                        {thread.anchor.quote}
                      </button>
                    ) : (
                      thread.anchor.quote
                    )}
                    {thread.anchorState === "orphan" && (
                      <span className="wiki-notes__gone">{t("comments.orphan")}</span>
                    )}
                  </blockquote>
                )}
                {commentView(thread)}
                {repliesOf(thread).map((reply) => (
                  <div key={reply.id} className="wiki-notes__reply">
                    {commentView(reply)}
                  </div>
                ))}
                {thread.status === "resolved" && (
                  <p className="wiki-notes__state">
                    {t("comments.resolvedBy", {
                      who: thread.handledBy === null ? "" : name(thread.handledBy),
                    })}
                  </p>
                )}
                <div className="wiki-notes__actions">
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<Icon icon={MessageSquare} />}
                    onClick={() => setReplying(replying === thread.id ? null : thread.id)}
                  >
                    {t("comments.reply")}
                  </Button>
                  {(mine(thread) || page.editable) &&
                    (thread.status === "open" ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={<Icon icon={Check} />}
                        loading={resolve.isPending && resolve.variables?.annotationId === thread.id}
                        onClick={() => resolve.mutate({ workspaceId, annotationId: thread.id })}
                      >
                        {t("comments.resolve")}
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={<Icon icon={RotateCcw} />}
                        loading={reopen.isPending && reopen.variables?.annotationId === thread.id}
                        onClick={() => reopen.mutate({ workspaceId, annotationId: thread.id })}
                      >
                        {t("comments.reopen")}
                      </Button>
                    ))}
                </div>
                {replying === thread.id && (
                  <Composer
                    label={t("comments.replyTo", { who: name(thread.author) })}
                    submit={t("comments.send")}
                    busy={comment.isPending}
                    value={replyDrafts[thread.id] ?? ""}
                    onChange={(next) => setReplyDraft(thread.id, next)}
                    onCancel={() => {
                      setReplying(null);
                      setReplyDraft(thread.id, "");
                    }}
                    onSubmit={(body, sent) =>
                      comment.mutate(
                        { workspaceId, pageId: page.slug, body: { body, parentId: thread.id } },
                        {
                          onSuccess: () => {
                            sent();
                            // Only this thread's reply closes: another one opened meanwhile stays.
                            setReplying((open) => (open === thread.id ? null : open));
                          },
                        },
                      )
                    }
                  />
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

/**
 * The anchor of a passage picked in the editor, on the published Markdown: the occurrence of the quote
 * whose surroundings match the editor's best, with up to 32 characters before and after it.
 */
/**
 * Whether a picked passage stands in the published text as it does in the editor: some occurrence of
 * it has all of the editor's text on both sides. `text` is the published page as the editor's text
 * (`EditorHandle.textOf`), not its Markdown, so formatting nearby is no difference. Where the published
 * text has less on a side than the editor gave, that occurrence is another passage: text not published
 * yet never matches the same words elsewhere.
 */
export function inPublished(text: string, picked: { quote: string; before: string; after: string }): boolean {
  const { quote, before, after } = picked;
  for (let at = text.indexOf(quote); at !== -1; at = text.indexOf(quote, at + 1)) {
    const end = at + quote.length;
    // Less text on a side than the editor gave makes a shorter slice, never equal to it.
    if (
      text.slice(Math.max(0, at - before.length), at) === before &&
      text.slice(end, end + after.length) === after
    )
      return true;
  }
  return false;
}

export function anchorFor(
  body: string,
  picked: { quote: string; before: string; after: string },
): WikiAnchor {
  const { quote, before, after } = picked;
  const CONTEXT = 32;
  let best = -1;
  let score = -1;
  for (let at = body.indexOf(quote); at !== -1; at = body.indexOf(quote, at + 1)) {
    let tail = 0;
    while (
      tail < before.length &&
      at - 1 - tail >= 0 &&
      body[at - 1 - tail] === before[before.length - 1 - tail]
    )
      tail++;
    let head = 0;
    const end = at + quote.length;
    while (head < after.length && end + head < body.length && body[end + head] === after[head]) head++;
    if (tail + head > score) {
      score = tail + head;
      best = at;
    }
  }
  if (best === -1) return { quote, prefix: before.slice(-CONTEXT), suffix: after.slice(0, CONTEXT) };
  return {
    quote,
    prefix: body.slice(Math.max(0, best - CONTEXT), best),
    suffix: body.slice(best + quote.length, best + quote.length + CONTEXT),
    position: best,
  };
}
