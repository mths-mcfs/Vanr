// Where a message is written: text with light formatting (its buttons show on demand), a quoted message,
// emoji, attachments, messages to begin with, and @mentions picked from the people and agents of the
// conversation. Enter sends and Shift+Enter breaks the line, except while a mention list is open or a
// character is being composed. The text is kept as a draft per conversation. Before it is sent, the agents
// that will answer are named above the field, by the server's own rule (each agent's mode in the channel,
// the thread, the mute); when one of them is already at work here, the person picks whether the message
// joins its run now or waits for its end.
import type { DirectoryMember, Message } from "@vanr/contract";
import { type AnswerPick, whoAnswers } from "@vanr/engine/reply-rule";
import { parseMentions } from "@vanr/engine/text";
import { AgentSigil, Avatar, Icon, Menu, MenuContent, MenuItem, MenuTrigger } from "@vanr/ui";
import {
  ArrowUp,
  AtSign,
  Bold,
  Code,
  Italic,
  Link,
  List,
  ListOrdered,
  type LucideIcon,
  Paperclip,
  Quote,
  Smile,
  SquareCode,
  Strikethrough,
  Type,
  X,
} from "lucide-react";
import { type KeyboardEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { useMessages } from "../../i18n/react.tsx";
import { useDraft } from "../../session/react.tsx";
import { AttachmentStrip, type AttachTarget, MAX_ATTACHMENTS, useAttachments } from "./attachments.tsx";
import { useConversation } from "./context.tsx";
import type { Delivery, Outgoing } from "./hooks.ts";
import { useAuthorName } from "./Message.tsx";

const EMOJI = [
  "😀",
  "😂",
  "🙂",
  "😉",
  "😍",
  "🤔",
  "😅",
  "😮",
  "😢",
  "🙏",
  "👏",
  "💪",
  "👍",
  "👎",
  "🔥",
  "✨",
  "🚀",
  "✅",
  "❌",
  "⚠️",
  "💡",
  "📌",
  "☕",
  "🎯",
];

/** How many people and agents the mention list offers at once. */
const MENTIONS = 6;
/** A quote keeps this much of the message it quotes. */
export const QUOTE_LENGTH = 140;

type Edit = { text: string; start: number; end: number };

/** Wraps the selection in a marker (or puts the empty pair at the caret). */
export function wrap(edit: Edit, before: string, after = before): Edit {
  const picked = edit.text.slice(edit.start, edit.end);
  const text = edit.text.slice(0, edit.start) + before + picked + after + edit.text.slice(edit.end);
  return { text, start: edit.start + before.length, end: edit.start + before.length + picked.length };
}

/** Starts every selected line (or the caret's line) with a prefix; numbered lists count up. */
export function prefixLines(edit: Edit, prefix: (index: number) => string): Edit {
  const from = edit.text.lastIndexOf("\n", edit.start - 1) + 1;
  const toBreak = edit.text.indexOf("\n", edit.end);
  const to = toBreak === -1 ? edit.text.length : toBreak;
  const lines = edit.text.slice(from, to).split("\n");
  const changed = lines.map((line, index) => prefix(index) + line).join("\n");
  const text = edit.text.slice(0, from) + changed + edit.text.slice(to);
  return { text, start: from, end: from + changed.length };
}

/** The mention being typed just before the caret: `@` at a word's start and what follows it. */
export function mentionAt(text: string, caret: number): { from: number; query: string } | null {
  const match = /(^|\s)@([\p{L}\p{N}_.-]*)$/u.exec(text.slice(0, caret));
  if (match === null) return null;
  return { from: caret - (match[2] ?? "").length - 1, query: match[2] ?? "" };
}

/** Who matches a query by name or handle: agents first, then people, at most MENTIONS. */
export function mentionChoices(
  people: readonly DirectoryMember[],
  query: string,
  me: string,
): DirectoryMember[] {
  const q = query.toLowerCase();
  const fits = (entry: DirectoryMember) =>
    entry.name.toLowerCase().includes(q) || (entry.handle ?? "").toLowerCase().includes(q);
  const pool = people.filter((entry) => !(entry.type === "person" && entry.id === me) && fits(entry));
  return [
    ...pool.filter((entry) => entry.type === "agent"),
    ...pool.filter((entry) => entry.type === "person"),
  ].slice(0, MENTIONS);
}

const handleOf = (entry: DirectoryMember) => entry.handle ?? entry.name.replace(/\s+/g, "");

/** Where the message goes, for who answers it: a DM, a thread with the agents that spoke in it. */
export type Audience = {
  isDm: boolean;
  threadAgentIds?: readonly string[];
  mutedAgentIds?: readonly string[];
};

/** The agents mentioned in a text, in the order they appear. */
export function mentionedAgents(text: string, people: readonly DirectoryMember[]): string[] {
  const byHandle = new Map(
    people.flatMap((entry) =>
      entry.type === "agent" && entry.handle !== null
        ? [[entry.handle.toLowerCase(), entry.id] as const]
        : [],
    ),
  );
  return parseMentions(text).flatMap((handle) => byHandle.get(handle) ?? []);
}

/** Who answers a text here, by the rule the server routes with. */
export function answering(text: string, people: readonly DirectoryMember[], audience: Audience): AnswerPick {
  return whoAnswers({
    agentMentionIds: mentionedAgents(text, people),
    isDm: audience.isDm,
    members: people.flatMap((entry) =>
      entry.type === "agent" ? [{ id: entry.id, mode: entry.replyMode ?? "mention" }] : [],
    ),
    mutedAgentIds: audience.mutedAgentIds ?? [],
    threadAgentIds: audience.threadAgentIds ?? [],
  });
}

type Tool = {
  key: string;
  icon: LucideIcon;
  label: "bold" | "italic" | "strike" | "code" | "fence" | "link" | "list" | "numbered" | "quote";
  apply: (edit: Edit) => Edit;
};

const TOOLS: Tool[] = [
  { key: "bold", icon: Bold, label: "bold", apply: (edit) => wrap(edit, "**") },
  { key: "italic", icon: Italic, label: "italic", apply: (edit) => wrap(edit, "_") },
  { key: "strike", icon: Strikethrough, label: "strike", apply: (edit) => wrap(edit, "~~") },
  { key: "code", icon: Code, label: "code", apply: (edit) => wrap(edit, "`") },
  { key: "fence", icon: SquareCode, label: "fence", apply: (edit) => wrap(edit, "```\n", "\n```") },
  { key: "link", icon: Link, label: "link", apply: (edit) => wrap(edit, "[", "](https://)") },
  { key: "list", icon: List, label: "list", apply: (edit) => prefixLines(edit, () => "- ") },
  {
    key: "numbered",
    icon: ListOrdered,
    label: "numbered",
    apply: (edit) => prefixLines(edit, (i) => `${i + 1}. `),
  },
  { key: "quote", icon: Quote, label: "quote", apply: (edit) => prefixLines(edit, () => "> ") },
];

export function Composer({
  quoting,
  onClearQuote,
  onSend,
  onTyping,
  audience,
  liveAgents,
  attach,
  draftId,
  placeholder,
  starters = [],
}: {
  quoting: Message | null;
  onClearQuote: () => void;
  onSend: (outgoing: Outgoing) => void;
  onTyping: () => void;
  audience: Audience;
  /** The agents with a run at work in this conversation now. */
  liveAgents?: ReadonlySet<string>;
  /** Where attachments go; without it the composer doesn't attach. */
  attach?: AttachTarget;
  /** Where the unsent text is kept; one per conversation or thread. */
  draftId: string;
  placeholder: string;
  /** Messages offered to begin with: one press writes it, and the person sends it or changes it. */
  starters?: readonly string[];
}) {
  const t = useMessages("chat");
  const { people, me, directory } = useConversation();
  const files = useAttachments(attach);
  const [delivery, setDelivery] = useState<Delivery>("now");
  const authorName = useAuthorName();
  const [text, setText, discard] = useDraft(draftId);
  const field = useRef<HTMLTextAreaElement>(null);
  const [caret, setCaret] = useState(0);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  const [formatting, setFormatting] = useState(false);
  const list = useId();
  const marks = useId();
  const pending = useRef<{ start: number; end: number } | null>(null);

  const typed = mentionAt(text, caret);
  const choices =
    typed === null || dismissed === typed.from ? [] : mentionChoices(people, typed.query, me.userId);
  const open = choices.length > 0;
  const selected = Math.min(active, Math.max(0, choices.length - 1));

  // The field grows with its text up to the height the stylesheet allows, then scrolls.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the height follows the text.
  useLayoutEffect(() => {
    const element = field.current;
    if (element === null) return;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
    if (pending.current !== null) {
      element.setSelectionRange(pending.current.start, pending.current.end);
      setCaret(pending.current.end);
      pending.current = null;
    }
  }, [text]);

  const change = (next: string) => {
    setText(next);
    if (next.trim() !== "") onTyping();
  };

  const applyEdit = (edit: Edit) => {
    pending.current = { start: edit.start, end: edit.end };
    change(edit.text);
    field.current?.focus();
  };

  const current = (): Edit => {
    const element = field.current;
    return { text, start: element?.selectionStart ?? text.length, end: element?.selectionEnd ?? text.length };
  };

  const insert = (words: string) => {
    const edit = current();
    const at = edit.start + words.length;
    applyEdit({
      text: edit.text.slice(0, edit.start) + words + edit.text.slice(edit.end),
      start: at,
      end: at,
    });
  };

  /** Opens the list of who to mention, as typing @ does. */
  const callSomeone = () => {
    const { text: written, start } = current();
    setDismissed(null);
    insert(/(^|\s)$/.test(written.slice(0, start)) ? "@" : " @");
  };

  const pick = (entry: DirectoryMember) => {
    if (typed === null) return;
    const insert = `@${handleOf(entry)} `;
    const next = text.slice(0, typed.from) + insert + text.slice(caret);
    const at = typed.from + insert.length;
    applyEdit({ text: next, start: at, end: at });
    setActive(0);
  };

  const answer = answering(text, people, audience);
  // One of the agents that will answer is already at work here: the person picks when it reads this.
  const busyAgent = answer.ids.find((agentId) => liveAgents?.has(agentId) === true);

  const send = () => {
    const body = text.trim();
    if (files.busy) {
      files.setNotice("wait");
      return;
    }
    if (body === "" && files.ready.length === 0) return;
    onSend({
      body,
      ...(files.ready.length > 0 && { files: files.ready }),
      ...(busyAgent !== undefined && { delivery }),
      ...(quoting !== null && {
        replyTo: quoting.id,
        replyExcerpt: {
          author: quoting.author,
          authorName: authorName(quoting.author),
          excerpt: quoting.body.slice(0, QUOTE_LENGTH),
          messageId: quoting.id,
          threadId: quoting.threadId,
        },
      }),
    });
    setText("");
    discard();
    onClearQuote();
    files.clear();
    setDelivery("now");
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (open) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setActive((selected + step + choices.length) % choices.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const entry = choices[selected];
        if (entry !== undefined) pick(entry);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        if (typed !== null) setDismissed(typed.from);
        return;
      }
    }
    if ((event.metaKey || event.ctrlKey) && (event.key === "b" || event.key === "i")) {
      event.preventDefault();
      applyEdit(wrap(current(), event.key === "b" ? "**" : "_"));
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      send();
    }
  };

  const answerers = answer.ids;
  const names = (ids: readonly string[]) => ids.map((agentId) => directory.agentName(agentId)).join(", ");
  const canSend = text.trim() !== "" || files.ready.length > 0;

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: dropping files is a shortcut; the button attaches too.
    <div
      className="chat-composer"
      data-dragging={files.dragging || undefined}
      onDragEnter={files.onDrag}
      onDragOver={files.onDrag}
      onDragLeave={files.onDragLeave}
      onDrop={files.onDrop}
    >
      {files.dragging && (
        <div className="chat-composer__drop" aria-hidden="true">
          <Icon icon={Paperclip} size="sm" />
          {t("attach.drop")}
        </div>
      )}
      {answerers.length > 0 && (
        <p className="chat-composer__answer">
          {answerers.map((agentId) => (
            <AgentSigil key={agentId} agentId={agentId} name={directory.agentName(agentId)} size="sm" />
          ))}
          <span>{t("composer.answering", { count: answerers.length, agents: names(answerers) })}</span>
          {answer.reason !== null && answer.reason !== "mention" && (
            <span className="chat-composer__why">· {t(`composer.why.${answer.reason}`)}</span>
          )}
        </p>
      )}
      {answer.silenced.length > 0 && (
        <p className="chat-composer__warn" role="status">
          {t("composer.silenced", { count: answer.silenced.length, agents: names(answer.silenced) })}
        </p>
      )}
      {busyAgent !== undefined && (
        <fieldset className="chat-delivery">
          <legend className="vr-visually-hidden">
            {t("delivery.label", { agent: directory.agentName(busyAgent) })}
          </legend>
          {(["now", "queue"] as const).map((choice) => (
            <label key={choice} className="chat-delivery__option">
              <input
                type="radio"
                name={`${list}-delivery`}
                className="vr-visually-hidden"
                checked={delivery === choice}
                onChange={() => setDelivery(choice)}
              />
              {t(`delivery.${choice}`)}
            </label>
          ))}
        </fieldset>
      )}
      {quoting !== null && (
        <div className="chat-composer__quote">
          <blockquote className="chat-quote">
            <span className="chat-quote__author">{authorName(quoting.author)}</span>
            <span className="chat-quote__text">{quoting.body.slice(0, QUOTE_LENGTH)}</span>
          </blockquote>
          <button
            type="button"
            className="chat-icon-button"
            aria-label={t("composer.dropQuote")}
            onClick={onClearQuote}
          >
            <Icon icon={X} size="sm" />
          </button>
        </div>
      )}
      {/* Only into an empty field: one never lands in, or over, what the person wrote. */}
      {text.trim() === "" && starters.length > 0 && (
        <ul className="chat-starters" aria-label={t("composer.starters")}>
          {starters.map((starter) => (
            <li key={starter}>
              <button type="button" className="chat-starter" onClick={() => insert(starter)}>
                {starter}
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="chat-composer__box">
        {open && (
          <div className="chat-mentions" id={list} role="listbox" aria-label={t("composer.mentions")}>
            {choices.map((entry, index) => (
              <div
                key={`${entry.type}-${entry.id}`}
                id={`${list}-${index}`}
                role="option"
                tabIndex={-1}
                aria-selected={index === selected}
                className="chat-mentions__option"
                onMouseDown={(event) => {
                  event.preventDefault();
                  pick(entry);
                }}
              >
                {entry.type === "agent" ? (
                  <AgentSigil agentId={entry.id} name="" size="sm" aria-hidden="true" />
                ) : (
                  <Avatar name={entry.name} size="sm" aria-hidden="true" />
                )}
                <span>{entry.name}</span>
                <span className="chat-mentions__handle">@{handleOf(entry)}</span>
              </div>
            ))}
          </div>
        )}
        <AttachmentStrip files={files} />
        {files.notice !== null && (
          <p className="chat-composer__warn" role="status">
            {files.notice === "wait" ? t("attach.wait") : t("attach.tooMany", { max: MAX_ATTACHMENTS })}
          </p>
        )}
        {formatting && (
          <div className="chat-composer__marks" id={marks} role="toolbar" aria-label={t("composer.marks")}>
            {TOOLS.map((tool) => (
              <button
                key={tool.key}
                type="button"
                className="chat-icon-button"
                aria-label={t(`mark.${tool.label}`)}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => applyEdit(tool.apply(current()))}
              >
                <Icon icon={tool.icon} size="sm" />
              </button>
            ))}
          </div>
        )}
        <div className="chat-composer__row">
          <button
            type="button"
            className="chat-icon-button"
            aria-label={t("composer.call")}
            onMouseDown={(event) => event.preventDefault()}
            onClick={callSomeone}
          >
            <Icon icon={AtSign} size="sm" />
          </button>
          {files.enabled && (
            <>
              <button
                type="button"
                className="chat-icon-button"
                aria-label={t("attach.button")}
                onClick={files.pick}
              >
                <Icon icon={Paperclip} size="sm" />
              </button>
              <input
                ref={files.input}
                type="file"
                multiple
                hidden
                aria-hidden="true"
                tabIndex={-1}
                onChange={(event) => {
                  files.add([...(event.target.files ?? [])]);
                  event.target.value = "";
                }}
              />
            </>
          )}
          <textarea
            ref={field}
            className="chat-composer__field"
            rows={1}
            value={text}
            placeholder={placeholder}
            aria-label={placeholder}
            aria-autocomplete="list"
            aria-controls={open ? list : undefined}
            aria-activedescendant={open ? `${list}-${selected}` : undefined}
            onChange={(event) => {
              change(event.target.value);
              setCaret(event.target.selectionStart);
              setDismissed(null);
            }}
            onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
            onKeyDown={onKeyDown}
            onPaste={files.onPaste}
          />
          <button
            type="button"
            className="chat-icon-button"
            aria-label={t("composer.marks")}
            aria-expanded={formatting}
            aria-controls={marks}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => setFormatting((value) => !value)}
          >
            <Icon icon={Type} size="sm" />
          </button>
          <Menu>
            <MenuTrigger asChild>
              <button type="button" className="chat-icon-button" aria-label={t("mark.emoji")}>
                <Icon icon={Smile} size="sm" />
              </button>
            </MenuTrigger>
            <MenuContent className="chat-emoji">
              {EMOJI.map((emoji) => (
                <MenuItem key={emoji} onSelect={() => insert(emoji)}>
                  {emoji}
                </MenuItem>
              ))}
            </MenuContent>
          </Menu>
          <button
            type="button"
            className="chat-composer__send"
            aria-label={
              busyAgent !== undefined && delivery === "queue" ? t("delivery.send") : t("composer.go")
            }
            disabled={!canSend}
            onClick={send}
          >
            <Icon icon={ArrowUp} size="sm" />
          </button>
        </div>
      </div>
    </div>
  );
}
