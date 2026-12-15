// One message of the conversation: who wrote it and when, what it quotes, its text and files, the
// notes the server adds (stopped, withdrawn, edited, deleted), what each agent did with a person's
// message, its reactions, and the cards it carries. A post still on its way says so; a failed one offers
// a retry. The author edits their message in place (the agent doesn't run again) and deletes it, as an
// admin may; a message waiting for an agent's run to end can be sent into the run now.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import { can, type HandledStatus, type Message, type ReactionCount } from "@vanr/contract";
import {
  AgentSigil,
  Avatar,
  Button,
  ConfirmDialog,
  Dialog,
  DialogClose,
  DialogContent,
  Field,
  Icon,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Skeleton,
  Textarea,
  Tooltip,
} from "@vanr/ui";
import {
  FileText,
  GraduationCap,
  ListPlus,
  MessageSquareReply,
  Pencil,
  Pin,
  Quote,
  SmilePlus,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { type KeyboardEvent, memo, useMemo, useState } from "react";
import { AppLink } from "../../app/navigation.tsx";
import { useErrorMessage } from "../../app/screens.tsx";
import { dateTimeFormat } from "../../i18n/format.ts";
import { useLocale, useLookup, useMessages } from "../../i18n/react.tsx";
import {
  ActionReceipt,
  ApprovalCard,
  ConnectorScopeCard,
  ConnectorTaskCardView,
  QuestionCard,
} from "../control/cards.ts";
import { useOutcome } from "../control/shared.tsx";
import { ChatCalendarProposal } from "../work/calendar/Proposal.tsx";
import { SpecFromConversation } from "../work/issues/Ai.tsx";
import { MessageBody } from "./body.tsx";
import { useConversation } from "./context.tsx";
import { ProcessDraftCard } from "./ProcessDraftCard.tsx";
import { SavedSteps } from "./Steps.tsx";

/** The reason codes the server holds an agent back with, each worded in the catalog. */
export const HELD_REASONS = ["not_in_channel", "audience", "personal_plan", "budget"] as const;

/** A known reason code; any other is worded only as "held back", never looked up. */
export const isHeldReason = (reason: string): reason is (typeof HELD_REASONS)[number] =>
  (HELD_REASONS as readonly string[]).includes(reason);

/** The quick reactions, in the order they are offered. */
export const QUICK_REACTIONS = ["👍", "❤️", "😄", "🎉", "👀", "✅"] as const;

export function useAuthorName() {
  const { directory } = useConversation();
  return (author: Message["author"]) =>
    author.type === "agent" ? directory.agentName(author.id) : directory.personName(author.id);
}

function AuthorMark({ author, name }: { author: Message["author"]; name: string }) {
  return author.type === "agent" ? (
    <AgentSigil agentId={author.id} name={name} size="md" />
  ) : (
    <Avatar name={name} size="md" />
  );
}

const CLOCK_TIME: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit" };
const FULL_TIMESTAMP: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
  second: "numeric",
};

export function clockTime(iso: string, locale: string) {
  return dateTimeFormat(locale, CLOCK_TIME).format(new Date(iso));
}

function Reactions({ message }: { message: Message }) {
  const t = useMessages("chat");
  const { workspaceId, me, directory, member } = useConversation();
  const describe = useErrorMessage("chat");
  const [failed, setFailed] = useState<string | null>(null);
  const add = useApiMutation("createMessageReaction", {
    invalidates: () => [
      { method: "listChannelMessages", args: { workspaceId, channelId: message.channelId } },
    ],
  });
  const clear = useApiMutation("clearMessageReactions", {
    invalidates: () => [
      { method: "listChannelMessages", args: { workspaceId, channelId: message.channelId } },
    ],
  });
  if (message.reactions.length === 0 && failed === null) return null;
  const toggle = (reaction: ReactionCount) => {
    const mine = reaction.userIds.includes(me.userId);
    const args = { workspaceId, messageId: message.id };
    const done = {
      onError: (error: unknown) => setFailed(describe(error)),
      onSuccess: () => setFailed(null),
    };
    if (mine) clear.mutate({ ...args, query: { reaction: reaction.reaction } }, done);
    else add.mutate({ ...args, body: { reaction: reaction.reaction } }, done);
  };
  const who = (reaction: ReactionCount) =>
    [
      ...reaction.userIds.map((id) => (id === me.userId ? t("reaction.you") : directory.personName(id))),
      ...reaction.agentIds.map((id) => directory.agentName(id)),
    ].join(", ");
  return (
    <div className="chat-reactions">
      {message.reactions.map((reaction) => {
        const mine = reaction.userIds.includes(me.userId);
        const label = t("reaction.label", { reaction: reaction.reaction, names: who(reaction) });
        return (
          <Tooltip key={reaction.reaction} content={label}>
            <button
              type="button"
              className="chat-reaction"
              aria-pressed={mine}
              aria-label={label}
              disabled={!member || add.isPending || clear.isPending}
              onClick={() => toggle(reaction)}
            >
              <span aria-hidden="true">{reaction.reaction}</span>
              <span aria-hidden="true">{reaction.count}</span>
            </button>
          </Tooltip>
        );
      })}
      {failed !== null && (
        <span className="chat-note chat-note--danger" role="alert">
          {t("reaction.failed", { error: failed })}
        </span>
      )}
    </div>
  );
}

const HANDLED: Record<HandledStatus, string> = {
  answered: "receipt.answered",
  silent: "receipt.silent",
  failed: "receipt.failed",
  canceled: "receipt.canceled",
  blocked: "receipt.blocked",
};

/** What each agent did with a person's message. */
function Receipts({ message }: { message: Message }) {
  const lookup = useLookup("chat");
  const t = useMessages("chat");
  const { directory, me } = useConversation();
  const { receipts } = message;
  const handled = new Set(receipts.handled.map((entry) => entry.agentId));
  const blocked = receipts.blocked ?? [];
  const lines = [
    ...receipts.claimedBy
      .filter((agentId) => !handled.has(agentId) && !blocked.some((entry) => entry.agentId === agentId))
      .map((agentId) => ({
        key: `claimed-${agentId}`,
        text: t("receipt.working", { agent: directory.agentName(agentId) }),
      })),
    ...(receipts.interruptedBy ?? []).map((agentId) => ({
      key: `interrupted-${agentId}`,
      text: lookup(HANDLED.failed, { agent: directory.agentName(agentId) }) ?? "",
      tone: "danger",
    })),
    ...receipts.handled.map((entry) => ({
      key: `handled-${entry.agentId}-${entry.runId}`,
      text: lookup(HANDLED[entry.status], { agent: directory.agentName(entry.agentId) }) ?? "",
      tone: entry.status === "failed" ? "danger" : undefined,
    })),
    ...blocked.map((entry) => ({
      key: `blocked-${entry.agentId}`,
      // The reason is a code: it reads in words, for who reads it. The author is told "you"; anyone else
      // reads the author's name. A code the web doesn't know yet says only that the agent was held back.
      text:
        (message.author.id === me.userId
          ? undefined
          : !isHeldReason(entry.reason)
            ? undefined
            : lookup(`receipt.held.${entry.reason}`, {
                agent: directory.agentName(entry.agentId),
                name: directory.personName(message.author.id),
              })) ??
        (isHeldReason(entry.reason)
          ? lookup(`blocked.${entry.reason}`, { agent: directory.agentName(entry.agentId) })
          : undefined) ??
        t("receipt.blocked", { agent: directory.agentName(entry.agentId) }),
      tone: "danger" as const,
    })),
  ];
  if (lines.length === 0) return null;
  return (
    <ul className="chat-receipts" aria-label={t("receipt.label")}>
      {lines.map((line) => (
        <li key={line.key} data-tone={"tone" in line ? line.tone : undefined}>
          {line.text}
        </li>
      ))}
    </ul>
  );
}

/** A message waiting for an agent's run to end; its author may send it into the run now. */
function Queued({ message }: { message: Message }) {
  const t = useMessages("chat");
  const describe = useErrorMessage("chat");
  const outcome = useOutcome();
  const { workspaceId, directory, me } = useConversation();
  const steer = useApiMutation("steerMessage", {
    invalidates: () => [
      { method: "listChannelMessages", args: { workspaceId, channelId: message.channelId } },
    ],
  });
  const waiting = message.receipts.queuedBy ?? [];
  if (waiting.length === 0) return null;
  const agents = waiting.map((agentId) => directory.agentName(agentId)).join(", ");
  const mine = message.author.type === "person" && message.author.id === me.userId;
  return (
    <p className="chat-note chat-queued" role="status">
      <span>{t("queue.waiting", { count: waiting.length, agents })}</span>
      {mine && (
        <Button
          size="sm"
          variant="ghost"
          loading={steer.isPending}
          onClick={() =>
            steer.mutate(
              { workspaceId, messageId: message.id },
              {
                onSuccess: (result) => {
                  if (!result.steered) outcome.done(t("queue.alreadyIn"));
                },
                onError: (error) => outcome.warn(t("queue.failed", { error: describe(error) })),
              },
            )
          }
        >
          {t("queue.now")}
        </Button>
      )}
    </p>
  );
}

/** Rewrites the author's message in place: Enter saves, Shift+Enter breaks the line, Escape gives up. */
function EditBox({ message, onClose }: { message: Message; onClose: () => void }) {
  const t = useMessages("chat");
  const common = useMessages("common");
  const describe = useErrorMessage("chat");
  const { workspaceId } = useConversation();
  const [text, setText] = useState(message.body);
  const edit = useApiMutation("editMessage", {
    invalidates: () => [
      { method: "listChannelMessages", args: { workspaceId, channelId: message.channelId } },
    ],
  });
  const body = text.trim();
  const empty = body === "" && (message.meta.files ?? []).length === 0;
  const save = () => {
    // One save at a time: a second one could land first and be overwritten by the earlier text.
    if (empty || edit.isPending) return;
    if (body === message.body.trim()) return onClose();
    edit.mutate({ workspaceId, messageId: message.id, body: { body } }, { onSuccess: onClose });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    } else if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      save();
    }
  };
  return (
    <div className="chat-edit">
      <Textarea
        aria-label={t("edit.label")}
        value={text}
        rows={Math.min(8, Math.max(2, text.split("\n").length))}
        autoFocus
        disabled={edit.isPending}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={onKeyDown}
      />
      {edit.isError && (
        <p className="chat-note chat-note--danger" role="alert">
          {describe(edit.error)}
        </p>
      )}
      <div className="chat-edit__bar">
        <span className="chat-edit__hint">{t("edit.hint")}</span>
        <Button size="sm" variant="ghost" onClick={onClose}>
          {common("action.cancel")}
        </Button>
        <Button size="sm" variant="primary" loading={edit.isPending} disabled={empty} onClick={save}>
          {t("edit.save")}
        </Button>
      </div>
    </div>
  );
}

export function ChatApproval({ approvalId }: { approvalId: string }) {
  const t = useMessages("chat");
  const common = useMessages("common");
  const { workspaceId, me, directory, readableChannels } = useConversation();
  const approval = useApiQuery("getApproval", { workspaceId, approvalId });
  if (approval.isPending)
    return (
      <div className="chat-decision" data-state="loading">
        <Skeleton shape="block" />
      </div>
    );
  if (approval.isError)
    return (
      <div className="chat-decision" data-state="error">
        <p className="chat-note chat-note--danger">
          {t("card.approvalFailed")}{" "}
          <button type="button" className="app-link-button" onClick={() => void approval.refetch()}>
            {common("action.retry")}
          </button>
        </p>
      </div>
    );
  return (
    <div className="chat-decision" data-status={approval.data.status}>
      <ApprovalCard
        workspaceId={workspaceId}
        approval={approval.data}
        me={me}
        directory={directory}
        readableChannels={readableChannels}
      />
    </div>
  );
}

/** The cards a message carries, each from the area that owns it. */
function Cards({ message }: { message: Message }) {
  const t = useMessages("chat");
  const { workspaceId, me, directory } = useConversation();
  const { meta } = message;
  return (
    <>
      {meta.approvalId !== undefined && <ChatApproval approvalId={meta.approvalId} />}
      {meta.question !== undefined && (
        <QuestionCard workspaceId={workspaceId} question={meta.question} me={me} directory={directory} />
      )}
      {meta.connectorScope !== undefined && message.author.type === "agent" && (
        <ConnectorScopeCard
          workspaceId={workspaceId}
          card={meta.connectorScope}
          agentId={message.author.id}
          me={me}
          directory={directory}
        />
      )}
      {meta.connectorTask !== undefined && message.author.type === "agent" && (
        <ConnectorTaskCardView
          workspaceId={workspaceId}
          card={meta.connectorTask}
          agentId={message.author.id}
          me={me}
          directory={directory}
        />
      )}
      {meta.processDraft !== undefined && (
        <ProcessDraftCard workspaceId={workspaceId} draft={meta.processDraft} />
      )}
      {meta.calendarProposal !== undefined && (
        <ChatCalendarProposal workspaceId={workspaceId} proposalId={meta.calendarProposal.proposalId} />
      )}
      {meta.proposalId !== undefined && (
        <p className="chat-note">
          {t("card.proposal")}{" "}
          <AppLink route="proposals" params={{ workspaceId }}>
            {t("card.proposalOpen")}
          </AppLink>
        </p>
      )}
      {message.actions.length > 0 && (
        <ActionReceipt workspaceId={workspaceId} message={message} me={me} directory={directory} />
      )}
    </>
  );
}

function Files({ message }: { message: Message }) {
  const t = useMessages("chat");
  const { workspaceId } = useConversation();
  const files = message.meta.files ?? [];
  if (files.length === 0) return null;
  return (
    <ul className="chat-files" aria-label={t("files.label")}>
      {files.map((file) => (
        <li key={file.id}>
          <Icon icon={FileText} size="sm" />
          {file.deleted ? (
            <span className="chat-files__gone">{t("files.deleted", { title: file.title })}</span>
          ) : (
            <AppLink route="files" params={{ workspaceId }} search={{ file: file.id }}>
              {file.title}
            </AppLink>
          )}
        </li>
      ))}
    </ul>
  );
}

function Actions({
  message,
  onQuote,
  onOpenThread,
  onEdit,
  pin,
}: {
  message: Message;
  onQuote: (message: Message) => void;
  onOpenThread: ((rootId: string) => void) | undefined;
  onEdit: () => void;
  pin: MessageItemProps["pin"];
}) {
  const t = useMessages("chat");
  const describe = useErrorMessage("chat");
  const outcome = useOutcome();
  const { workspaceId, member, me } = useConversation();
  const [correcting, setCorrecting] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const react = useApiMutation("createMessageReaction", {
    invalidates: () => [
      { method: "listChannelMessages", args: { workspaceId, channelId: message.channelId } },
    ],
  });
  const remove = useApiMutation("deleteMessage", {
    invalidates: () => [
      { method: "listChannelMessages", args: { workspaceId, channelId: message.channelId } },
    ],
  });
  const mine = message.author.type === "person" && message.author.id === me.userId;
  // The server decides; these only hide what it would refuse: the author edits, the author or an admin deletes.
  const mayDelete = mine || can(me.role, "configure");
  if (!member) return null;
  return (
    <div className="chat-message__actions" role="toolbar" aria-label={t("tools.label")}>
      <Menu>
        <MenuTrigger asChild>
          <button type="button" className="chat-icon-button" aria-label={t("tools.react")}>
            <Icon icon={SmilePlus} size="sm" />
          </button>
        </MenuTrigger>
        <MenuContent className="chat-quick-reactions">
          {QUICK_REACTIONS.map((reaction) => (
            <MenuItem
              key={reaction}
              aria-label={t("tools.reactWith", { reaction })}
              onSelect={() =>
                react.mutate(
                  { workspaceId, messageId: message.id, body: { reaction } },
                  { onError: (error) => outcome.warn(t("reaction.failed", { error: describe(error) })) },
                )
              }
            >
              {reaction}
            </MenuItem>
          ))}
        </MenuContent>
      </Menu>
      <button
        type="button"
        className="chat-icon-button"
        aria-label={t("tools.quote")}
        onClick={() => onQuote(message)}
      >
        <Icon icon={Quote} size="sm" />
      </button>
      {onOpenThread !== undefined && message.threadId === null && (
        <button
          type="button"
          className="chat-icon-button"
          aria-label={t("tools.thread")}
          onClick={() => onOpenThread(message.id)}
        >
          <Icon icon={MessageSquareReply} size="sm" />
        </button>
      )}
      {pin !== undefined && (
        <button
          type="button"
          className="chat-icon-button"
          aria-pressed={pin.isPinned(message.id)}
          aria-label={t("tools.pin")}
          disabled={!pin.ready}
          onClick={() => pin.toggle(message.id)}
        >
          <Icon icon={Pin} size="sm" />
        </button>
      )}
      {message.author.type === "agent" && (
        <button
          type="button"
          className="chat-icon-button"
          aria-label={t("tools.correct")}
          onClick={() => setCorrecting(true)}
        >
          <Icon icon={GraduationCap} size="sm" />
        </button>
      )}
      <button
        type="button"
        className="chat-icon-button"
        aria-label={t("tools.issue")}
        onClick={() => setDrafting(true)}
      >
        <Icon icon={ListPlus} size="sm" />
      </button>
      {mine && (
        <button type="button" className="chat-icon-button" aria-label={t("tools.edit")} onClick={onEdit}>
          <Icon icon={Pencil} size="sm" />
        </button>
      )}
      {mayDelete && (
        <ConfirmDialog
          open={deleting}
          onOpenChange={setDeleting}
          trigger={
            <button type="button" className="chat-icon-button" aria-label={t("tools.delete")}>
              <Icon icon={Trash2} size="sm" />
            </button>
          }
          title={t("delete.title")}
          description={t("delete.text")}
          confirmLabel={t("delete.confirm")}
          cancelLabel={t("delete.keep")}
          tone="danger"
          onConfirm={() => {
            setDeleting(false);
            remove.mutate(
              { workspaceId, messageId: message.id },
              { onError: (error) => outcome.warn(t("delete.failed", { error: describe(error) })) },
            );
          }}
        />
      )}
      {correcting && <Correction message={message} onClose={() => setCorrecting(false)} />}
      {drafting && (
        // In a thread (a routine test's opener roots its own), the whole thread; outside one, the channel's last
        // messages up to this one.
        <SpecFromConversation
          workspaceId={workspaceId}
          channelId={message.channelId}
          threadId={
            message.threadId ??
            (message.replyCount > 0 || message.meta.routine?.test === true ? message.id : null)
          }
          messageId={message.id}
          onClose={() => setDrafting(false)}
        />
      )}
    </div>
  );
}

/** The most a correction may say: the agent keeps it as a lesson. */
export const CORRECTION_MAX = 4000;

/** Tells the agent what was wrong with an answer; it keeps the correction as a lesson. */
function Correction({ message, onClose }: { message: Message; onClose: () => void }) {
  const t = useMessages("chat");
  const common = useMessages("common");
  const describe = useErrorMessage("chat");
  const { workspaceId, directory } = useConversation();
  const outcome = useOutcome();
  const [text, setText] = useState("");
  const send = useApiMutation("createMessageFeedback", {
    invalidates: () => [
      { method: "listChannelMessages", args: { workspaceId, channelId: message.channelId } },
    ],
  });
  const agent = directory.agentName(message.author.id);
  const body = text.trim();
  const tooLong = body.length > CORRECTION_MAX;
  const submit = () => {
    if (body === "" || tooLong) return;
    send.mutate(
      { workspaceId, messageId: message.id, body: { body } },
      {
        onSuccess: () => {
          outcome.done(t("correct.sent", { agent }));
          onClose();
        },
      },
    );
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        closeLabel={common("action.close")}
        title={t("correct.title", { agent })}
        description={t("correct.lead", { agent })}
        footer={
          <>
            <DialogClose asChild>
              <Button variant="ghost">{common("action.cancel")}</Button>
            </DialogClose>
            <Button
              variant="primary"
              loading={send.isPending}
              disabled={body === "" || tooLong}
              onClick={submit}
            >
              {t("correct.send")}
            </Button>
          </>
        }
      >
        <Field
          label={t("correct.label")}
          hint={t("correct.count", { count: body.length, max: CORRECTION_MAX })}
          error={
            tooLong
              ? t("correct.tooLong", { max: CORRECTION_MAX })
              : send.isError
                ? describe(send.error)
                : undefined
          }
        >
          <Textarea value={text} rows={5} onChange={(event) => setText(event.target.value)} />
        </Field>
      </DialogContent>
    </Dialog>
  );
}

export type MessageItemProps = {
  message: Message;
  /** The author wrote the message just before too: the name and the mark are left out. */
  continued: boolean;
  onQuote: (message: Message) => void;
  onRetry: (message: Message) => void;
  /** Opens the thread of a message; left out inside a thread. */
  onOpenThread?: (rootId: string) => void;
  /** Pins and unpins, for a member of a channel. */
  pin?: { ready: boolean; isPinned: (messageId: string) => boolean; toggle: (messageId: string) => void };
};

function MessageItemView({ message, continued, onQuote, onRetry, onOpenThread, pin }: MessageItemProps) {
  const t = useMessages("chat");
  const lookup = useLookup("chat");
  const { locale } = useLocale();
  const { mention, directory, me } = useConversation();
  const authorName = useAuthorName();
  const name = authorName(message.author);
  const { meta } = message;
  const retracted = meta.retracted;
  const when = clockTime(message.createdAt, locale);
  const templated =
    meta.bodyTemplate === undefined ? undefined : lookup(`template.${meta.bodyTemplate}`, meta.templateVars);
  const sending = message.local === "pending";
  const failed = message.local === "failed";
  const deleted = message.deletedAt != null;
  const [editing, setEditing] = useState(false);
  const codeLabels = useMemo(
    () => ({
      copy: t("code.copy"),
      copied: t("code.copied"),
      copyFailed: t("code.copyFailed"),
      copyLabel: t("code.copyLabel"),
      copiedLabel: t("code.copiedLabel"),
      plain: t("code.plain"),
      diff: t("code.diff"),
    }),
    [t],
  );

  return (
    <article
      className="chat-message"
      data-continued={continued || undefined}
      data-author={message.author.type}
      data-mine={(message.author.type === "person" && message.author.id === me.userId) || undefined}
      data-local={message.local}
      data-retracted={retracted !== undefined || undefined}
      data-deleted={deleted || undefined}
      aria-label={t("post.label", { name, time: when })}
    >
      <div className="chat-message__mark">
        {!continued && <AuthorMark author={message.author} name={name} />}
      </div>
      <div className="chat-message__main">
        {!continued && (
          <header className="chat-message__head">
            <span className="chat-message__author">{name}</span>
            <time
              className="chat-message__time"
              dateTime={message.createdAt}
              title={dateTimeFormat(locale, FULL_TIMESTAMP).format(new Date(message.createdAt))}
            >
              {when}
            </time>
            {message.editedAt !== null && !deleted && (
              <span className="chat-message__flag">{t("post.edited")}</span>
            )}
            {meta.draft !== undefined && (
              <span className="chat-message__flag">
                {t(meta.draft.edited ? "post.draftEdited" : "post.draftPosted", {
                  name: directory.personName(meta.draft.by),
                })}
              </span>
            )}
          </header>
        )}
        {deleted ? (
          <p className="chat-retracted">{t("post.deleted")}</p>
        ) : retracted !== undefined ? (
          <p className="chat-retracted">
            {t("post.withdrawn", { name: directory.personName(retracted.actorUserId) })}
          </p>
        ) : editing ? (
          <EditBox message={message} onClose={() => setEditing(false)} />
        ) : (
          <>
            {meta.replyTo !== undefined && (
              <blockquote className="chat-quote">
                <span className="chat-quote__author">{meta.replyTo.authorName}</span>
                <span className="chat-quote__text">{meta.replyTo.excerpt}</span>
              </blockquote>
            )}
            {(templated ?? message.body) !== "" && (
              <MessageBody text={templated ?? message.body} mention={mention} codeLabels={codeLabels} />
            )}
            <Files message={message} />
            {meta.canceled === true && <p className="chat-note">{t("post.stopped")}</p>}
            {meta.interrupted === true && <p className="chat-note">{t("post.interrupted")}</p>}
            {message.memories.length > 0 && (
              <ul className="chat-memories" aria-label={t("recall.label")}>
                {message.memories.map((memory) => (
                  <li key={memory.id}>
                    {t("recall.saved", { agent: directory.agentName(memory.agentId), text: memory.text })}
                  </li>
                ))}
              </ul>
            )}
            <Cards message={message} />
            {message.author.type === "agent" && message.runId !== null && (meta.toolSteps ?? 0) > 0 && (
              <SavedSteps runId={message.runId} count={meta.toolSteps ?? 0} />
            )}
            {message.author.type === "person" && <Receipts message={message} />}
            {message.author.type === "person" && <Queued message={message} />}
            <Reactions message={message} />
          </>
        )}
        {/* A deleted or withdrawn root keeps its thread: the replies stay. */}
        {onOpenThread !== undefined && message.replyCount > 0 && !editing && (
          <button type="button" className="chat-replies" onClick={() => onOpenThread(message.id)}>
            {t("thread.replies", { count: message.replyCount })}
          </button>
        )}
        {sending && (
          <p className="chat-note" role="status">
            {t("post.sending")}
          </p>
        )}
        {failed && (
          <p className="chat-note chat-note--danger" role="alert">
            <Icon icon={TriangleAlert} size="sm" />
            {t("post.failed")}{" "}
            <Button size="sm" variant="ghost" onClick={() => onRetry(message)}>
              {t("post.retry")}
            </Button>
          </p>
        )}
      </div>
      {message.local === undefined && retracted === undefined && !deleted && !editing && (
        <Actions
          message={message}
          onQuote={onQuote}
          onOpenThread={onOpenThread}
          onEdit={() => setEditing(true)}
          pin={pin}
        />
      )}
    </article>
  );
}

export const MessageItem = memo(MessageItemView);
