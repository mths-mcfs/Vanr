// Where a message is written: text with light formatting (its buttons show on demand), a quoted message,
// emoji, attachments, structured context chips (#channel, [[wiki page]]), messages to begin with, and
// @mentions picked from the people and agents of the conversation. Enter sends and Shift+Enter breaks
// the line, except while a picker option is active or a character is being composed. The text and chips
// are kept as a draft per conversation. The field sits on top of a raised box, its tools under it, the send button
// at the end, and the messages to begin with under the box. Before it is sent, the agents that will answer are named above
// the field, by the server's own rule (each agent's mode in the channel, the thread, the mute); when one
// of them is already at work here, the person picks whether the message joins its run now or waits for
// its end.
import { useApiQuery } from "@vanr/client/react";
import type { Channel, DirectoryMember, Message, WikiPageSummary } from "@vanr/contract";
import { type AnswerPick, whoAnswers } from "@vanr/engine/reply-rule";
import { parseMentions } from "@vanr/engine/text";
import { parseWikiLinks, stripMd } from "@vanr/engine/wiki/links";
import { AgentSigil, Avatar, Chip, Icon, Menu, MenuContent, MenuItem, MenuTrigger } from "@vanr/ui";
import {
  ArrowUp,
  AtSign,
  Bold,
  BookOpen,
  Code,
  Hash,
  Italic,
  Link,
  List,
  ListOrdered,
  Lock,
  type LucideIcon,
  MessagesSquare,
  Paperclip,
  Quote,
  Smile,
  SquareCode,
  Strikethrough,
  Type,
  X,
} from "lucide-react";
import { type KeyboardEvent, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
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

export type PickerTrigger = {
  kind: "mention" | "channel" | "wiki";
  from: number;
  query: string;
};

/** The active autocomplete trigger just before the caret: `[[` wiki page, `#` channel, or `@` mention. */
export function pickerTriggerAt(text: string, caret: number): PickerTrigger | null {
  const before = text.slice(0, caret);
  const wiki = /\[\[([^[\]\n]*)$/.exec(before);
  if (wiki !== null) {
    const query = wiki[1] ?? "";
    return { kind: "wiki", from: caret - query.length - 2, query };
  }
  const channel = /(^|\s)#([\p{L}\p{N}_-]*)$/u.exec(before);
  if (channel !== null) {
    const query = channel[2] ?? "";
    return { kind: "channel", from: caret - query.length - 1, query };
  }
  const mention = mentionAt(text, caret);
  return mention === null ? null : { kind: "mention", ...mention };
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

/** Channels matching a `#` query: prefix name matches first, then substring/topic matches. */
export function channelChoices(channels: readonly Channel[], query: string): Channel[] {
  const q = query.trim().toLowerCase();
  if (q === "") return channels.slice(0, MENTIONS);
  const prefix: Channel[] = [];
  const rest: Channel[] = [];
  for (const channel of channels) {
    const name = channel.name.toLowerCase();
    if (name.startsWith(q)) prefix.push(channel);
    else if (name.includes(q) || channel.topic.toLowerCase().includes(q)) rest.push(channel);
  }
  return [...prefix, ...rest].slice(0, MENTIONS);
}

/** Wiki pages matching a `[[` query: prefix title matches first, then title/slug/folder/altTitle matches. */
export function wikiChoices(pages: readonly WikiPageSummary[], query: string): WikiPageSummary[] {
  const q = query.trim().toLowerCase();
  if (q === "") return pages.slice(0, MENTIONS);
  const prefix: WikiPageSummary[] = [];
  const rest: WikiPageSummary[] = [];
  for (const page of pages) {
    const title = page.title.toLowerCase();
    if (title.startsWith(q)) prefix.push(page);
    else if (
      title.includes(q) ||
      page.slug.toLowerCase().includes(q) ||
      page.folder.toLowerCase().includes(q) ||
      page.altTitles.some((alt) => alt.toLowerCase().includes(q))
    )
      rest.push(page);
  }
  return [...prefix, ...rest].slice(0, MENTIONS);
}

/** A structured context reference attached as a removable pill chip inside the Composer. */
export type ContextChip =
  | { kind: "channel"; id: string; name: string }
  | { kind: "wiki"; slug: string; title: string; folder?: string; disambiguate?: boolean };

const chipKey = (chip: ContextChip) => (chip.kind === "channel" ? `ch:${chip.id}` : `wiki:${chip.slug}`);

const WIKI_TARGET_UNSAFE = /[[\]|#\\\r\n`]|%%/;
const WIKI_LABEL_UNSAFE = /[[\]|\\\r\n`]|%%/;

function titleRoundTripsAsTarget(title: string): boolean {
  const trimmed = title.trim();
  if (trimmed === "" || trimmed !== title || WIKI_TARGET_UNSAFE.test(title)) return false;
  const parsed = parseWikiLinks(`[[${title}]]`);
  if (parsed.length !== 1) return false;
  const ref = parsed[0];
  return (
    ref !== undefined &&
    !ref.embed &&
    ref.raw === `[[${title}]]` &&
    ref.target === title &&
    ref.anchor === null &&
    ref.linkText === null &&
    stripMd(ref.target) === title
  );
}

const chipReference = (chip: ContextChip, disambiguate = false) => {
  if (chip.kind === "channel") return `#${chip.name}`;
  if (!disambiguate && chip.disambiguate !== true && titleRoundTripsAsTarget(chip.title)) {
    const candidate = `[[${chip.title}]]`;
    if (parseMentions(candidate).length === 0) return candidate;
  }
  // Shared-title pages and titles containing link grammar delimiters or @mentions target the unique
  // slug (`resolveTarget` step 1). Never emit a display label that introduces an @mention.
  const label = chip.title.trim();
  if (label !== "" && !WIKI_LABEL_UNSAFE.test(label)) {
    const candidate = `[[${chip.slug}|${label}]]`;
    const parsed = parseWikiLinks(candidate);
    if (
      parseMentions(candidate).length === 0 &&
      parsed.length === 1 &&
      !parsed[0]?.embed &&
      parsed[0]?.raw === candidate &&
      parsed[0]?.target === chip.slug &&
      parsed[0]?.anchor === null &&
      parsed[0]?.linkText === label
    ) {
      return candidate;
    }
  }
  return `[[${chip.slug}]]`;
};

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function bodyContainsChip(body: string, chip: ContextChip, disambiguate = false): boolean {
  if (chip.kind === "wiki") {
    // Use the shared Obsidian/Vanr wiki parser so code spans, comments, and escaped `\[[` never count as links.
    const targets = new Set(
      parseWikiLinks(body)
        .filter((ref) => !ref.embed && ref.target !== "")
        .map((ref) => stripMd(ref.target).toLowerCase()),
    );
    if (targets.has(chip.slug.toLowerCase())) return true;
    const titleSafe = titleRoundTripsAsTarget(chip.title);
    const folderTarget =
      titleSafe && chip.folder !== undefined && chip.folder !== "" && !WIKI_TARGET_UNSAFE.test(chip.folder)
        ? `${chip.folder}/${chip.title}`.toLowerCase()
        : null;
    if (folderTarget !== null && targets.has(folderTarget)) return true;
    if (disambiguate || chip.disambiguate === true || !titleSafe) return false;
    return targets.has(chip.title.toLowerCase());
  }
  const pattern = new RegExp(`(^|[\\s([{>"'*_~])#${escapeRegExp(chip.name)}(?=$|[\\s)\\]}<.,;:!?'"])`, "i");
  return pattern.test(body);
}

/** Serializes the composer text and selected context chips into a clean body-only message string. */
export function serializeBodyWithChips(text: string, chips: readonly ContextChip[]): string {
  const trimmed = text.trim();
  const seen = new Set<string>();
  const uniqueChips: ContextChip[] = [];
  const wikiTitleCounts = new Map<string, number>();
  for (const chip of chips) {
    const key = chipKey(chip);
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueChips.push(chip);
    if (chip.kind === "wiki") {
      const lower = chip.title.toLowerCase();
      wikiTitleCounts.set(lower, (wikiTitleCounts.get(lower) ?? 0) + 1);
    }
  }
  const refs: string[] = [];
  for (const chip of uniqueChips) {
    const disambiguate =
      chip.kind === "wiki" &&
      (chip.disambiguate === true || (wikiTitleCounts.get(chip.title.toLowerCase()) ?? 0) > 1);
    if (!bodyContainsChip(trimmed, chip, disambiguate)) refs.push(chipReference(chip, disambiguate));
  }
  if (refs.length === 0) return trimmed;
  if (trimmed === "") return refs.join(" ");
  return `${trimmed}\n\n${refs.join(" ")}`;
}

function parseDraftChips(raw: string): ContextChip[] {
  if (raw === "") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: ContextChip[] = [];
    for (const item of parsed) {
      if (typeof item !== "object" || item === null) continue;
      const rec = item as Record<string, unknown>;
      if (rec.kind === "channel" && typeof rec.id === "string" && typeof rec.name === "string") {
        out.push({ kind: "channel", id: rec.id, name: rec.name });
      } else if (rec.kind === "wiki" && typeof rec.slug === "string" && typeof rec.title === "string") {
        out.push({
          kind: "wiki",
          slug: rec.slug,
          title: rec.title,
          ...(typeof rec.folder === "string" && rec.folder !== "" ? { folder: rec.folder } : {}),
          ...(rec.disambiguate === true ? { disambiguate: true } : {}),
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

type PickerOption =
  | { kind: "mention"; entry: DirectoryMember }
  | { kind: "channel"; entry: Channel }
  | { kind: "wiki"; entry: WikiPageSummary };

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
  label,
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
  /** The field's name for assistive tech, when the placeholder says more than what the field is. */
  label?: string;
  /** Messages offered to begin with: one press writes it, and the person sends it or changes it. */
  starters?: readonly string[];
}) {
  const t = useMessages("chat");
  const { workspaceId, people, channels, channelsLoading, me, directory } = useConversation();
  const files = useAttachments(attach);
  const [delivery, setDelivery] = useState<Delivery>("now");
  const authorName = useAuthorName();
  const [text, setText, discard] = useDraft(draftId);
  const [rawChips, setRawChips, discardChips] = useDraft(`${draftId}:context`);
  const chips = useMemo(() => parseDraftChips(rawChips), [rawChips]);
  const field = useRef<HTMLTextAreaElement>(null);
  const [caret, setCaret] = useState(0);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  const [formatting, setFormatting] = useState(false);
  const [wikiRequested, setWikiRequested] = useState(false);
  const list = useId();
  const marks = useId();
  const pending = useRef<{ start: number; end: number } | null>(null);

  const typed = pickerTriggerAt(text, caret);
  const activeTrigger = typed !== null && dismissed !== typed.from ? typed : null;
  const wikiQuery = useApiQuery(
    "listWikiPages",
    { workspaceId },
    { enabled: activeTrigger?.kind === "wiki" || wikiRequested },
  );

  const options: PickerOption[] = useMemo(() => {
    if (activeTrigger === null) return [];
    if (activeTrigger.kind === "mention") {
      return mentionChoices(people, activeTrigger.query, me.userId).map((entry) => ({
        kind: "mention" as const,
        entry,
      }));
    }
    if (activeTrigger.kind === "channel") {
      return channelChoices(channels, activeTrigger.query).map((entry) => ({
        kind: "channel" as const,
        entry,
      }));
    }
    return wikiChoices(wikiQuery.data ?? [], activeTrigger.query).map((entry) => ({
      kind: "wiki" as const,
      entry,
    }));
  }, [activeTrigger, people, me.userId, channels, wikiQuery.data]);

  const pickerStatus: string | null = useMemo(() => {
    if (activeTrigger === null || activeTrigger.kind === "mention" || options.length > 0) return null;
    if (activeTrigger.kind === "channel") {
      if (channelsLoading) return t("composer.channelsLoading");
      return activeTrigger.query === ""
        ? t("composer.channelsEmpty")
        : t("composer.noMatches", { query: activeTrigger.query });
    }
    if (wikiQuery.isPending) return t("composer.wikiLoading");
    if (wikiQuery.isError) return t("composer.wikiFailed");
    return activeTrigger.query === ""
      ? t("composer.wikiEmpty")
      : t("composer.noMatches", { query: activeTrigger.query });
  }, [activeTrigger, options.length, channelsLoading, wikiQuery.isPending, wikiQuery.isError, t]);

  const open = activeTrigger !== null && (options.length > 0 || pickerStatus !== null);
  const selected = Math.min(active, Math.max(0, options.length - 1));

  const saveChips = (next: readonly ContextChip[]) => {
    if (next.length === 0) {
      setRawChips("");
      discardChips();
    } else {
      setRawChips(JSON.stringify(next));
    }
  };

  const addChip = (chip: ContextChip) => {
    const key = chipKey(chip);
    if (chips.some((existing) => chipKey(existing) === key)) return;
    saveChips([...chips, chip]);
  };

  const removeChip = (chip: ContextChip) => {
    const key = chipKey(chip);
    saveChips(chips.filter((existing) => chipKey(existing) !== key));
    field.current?.focus();
  };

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

  const pickOption = (option: PickerOption) => {
    if (activeTrigger === null) return;
    if (option.kind === "mention") {
      const inserted = `@${handleOf(option.entry)} `;
      const next = text.slice(0, activeTrigger.from) + inserted + text.slice(caret);
      const at = activeTrigger.from + inserted.length;
      applyEdit({ text: next, start: at, end: at });
      setActive(0);
      return;
    }
    const beforeToken = text.slice(0, activeTrigger.from);
    let afterToken = text.slice(caret);
    if (option.kind === "wiki" && afterToken.startsWith("]]")) afterToken = afterToken.slice(2);
    const trimmedAfter =
      beforeToken.endsWith(" ") && afterToken.startsWith(" ") ? afterToken.slice(1) : afterToken;
    const next = beforeToken + trimmedAfter;
    const at = beforeToken.length;
    if (option.kind === "channel") {
      addChip({ kind: "channel", id: option.entry.id, name: option.entry.name });
    } else {
      const titleLower = option.entry.title.toLowerCase();
      const disambiguate = (wikiQuery.data ?? []).some(
        (other) =>
          other.slug !== option.entry.slug &&
          (other.title.toLowerCase() === titleLower || other.slug.toLowerCase() === titleLower),
      );
      addChip({
        kind: "wiki",
        slug: option.entry.slug,
        title: option.entry.title,
        ...(option.entry.folder !== "" ? { folder: option.entry.folder } : {}),
        ...(disambiguate ? { disambiguate: true } : {}),
      });
    }
    applyEdit({ text: next, start: at, end: at });
    setActive(0);
  };

  const serializedBody = useMemo(() => serializeBodyWithChips(text, chips), [text, chips]);
  const answer = answering(serializedBody, people, audience);
  // One of the agents that will answer is already at work here: the person picks when it reads this.
  const busyAgent = answer.ids.find((agentId) => liveAgents?.has(agentId) === true);

  const send = () => {
    const body = serializedBody;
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
    setRawChips("");
    discardChips();
    onClearQuote();
    files.clear();
    setDelivery("now");
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (open) {
      if (event.key === "Escape") {
        event.preventDefault();
        if (activeTrigger !== null) setDismissed(activeTrigger.from);
        return;
      }
      if (options.length > 0) {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          const step = event.key === "ArrowDown" ? 1 : -1;
          setActive((selected + step + options.length) % options.length);
          return;
        }
        if (event.key === "Enter" || event.key === "Tab") {
          event.preventDefault();
          const entry = options[selected];
          if (entry !== undefined) pickOption(entry);
          return;
        }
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

  const wikiCounts = useMemo(() => {
    const titles = new Map<string, number>();
    const folderTitles = new Map<string, number>();
    for (const chip of chips) {
      if (chip.kind !== "wiki") continue;
      const lower = chip.title.toLowerCase();
      titles.set(lower, (titles.get(lower) ?? 0) + 1);
      const folderKey = `${(chip.folder ?? "").toLowerCase()}/${lower}`;
      folderTitles.set(folderKey, (folderTitles.get(folderKey) ?? 0) + 1);
    }
    return { titles, folderTitles };
  }, [chips]);
  const answerers = answer.ids;
  const names = (ids: readonly string[]) => ids.map((agentId) => directory.agentName(agentId)).join(", ");
  const canSend = serializedBody !== "" || files.ready.length > 0;
  const pickerLabel =
    activeTrigger?.kind === "channel"
      ? t("composer.channels")
      : activeTrigger?.kind === "wiki"
        ? t("composer.wikiPages")
        : t("composer.mentions");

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
      <div className="chat-composer__box">
        {open && (
          <div className="chat-mentions" id={list} role="listbox" aria-label={pickerLabel}>
            {options.length > 0 ? (
              options.map((option, index) => {
                const key =
                  option.kind === "mention"
                    ? `m-${option.entry.type}-${option.entry.id}`
                    : option.kind === "channel"
                      ? `c-${option.entry.id}`
                      : `w-${option.entry.slug}`;
                return (
                  <div
                    key={key}
                    id={`${list}-${index}`}
                    role="option"
                    tabIndex={-1}
                    aria-selected={index === selected}
                    className="chat-mentions__option"
                    onMouseDown={(event) => {
                      event.preventDefault();
                      pickOption(option);
                    }}
                  >
                    {option.kind === "mention" ? (
                      <>
                        {option.entry.type === "agent" ? (
                          <AgentSigil agentId={option.entry.id} name="" size="sm" aria-hidden="true" />
                        ) : (
                          <Avatar name={option.entry.name} size="sm" aria-hidden="true" />
                        )}
                        <span className="chat-mentions__title">{option.entry.name}</span>
                        <span className="chat-mentions__handle">@{handleOf(option.entry)}</span>
                      </>
                    ) : option.kind === "channel" ? (
                      <>
                        <Icon icon={option.entry.visibility === "private" ? Lock : Hash} size="sm" />
                        <span className="chat-mentions__title">#{option.entry.name}</span>
                        {option.entry.topic !== "" && (
                          <span className="chat-mentions__handle">{option.entry.topic}</span>
                        )}
                      </>
                    ) : (
                      <>
                        <Icon icon={BookOpen} size="sm" />
                        <span className="chat-mentions__title">{option.entry.title}</span>
                        {option.entry.folder !== "" && (
                          <span className="chat-mentions__handle">{option.entry.folder}</span>
                        )}
                      </>
                    )}
                  </div>
                );
              })
            ) : (
              <div className="chat-mentions__state" role="status">
                {pickerStatus}
              </div>
            )}
          </div>
        )}
        {chips.length > 0 && (
          <ul className="chat-context-chips" aria-label={t("composer.contextList")}>
            {chips.map((chip) => {
              const disambiguate =
                chip.kind === "wiki" &&
                (chip.disambiguate === true || (wikiCounts.titles.get(chip.title.toLowerCase()) ?? 0) > 1);
              const duplicateFolderTitle =
                chip.kind === "wiki" &&
                (wikiCounts.folderTitles.get(
                  `${(chip.folder ?? "").toLowerCase()}/${chip.title.toLowerCase()}`,
                ) ?? 0) > 1;
              const label =
                chip.kind === "channel"
                  ? `#${chip.name}`
                  : !disambiguate
                    ? chip.title
                    : chip.folder !== undefined && chip.folder !== "" && !duplicateFolderTitle
                      ? `${chip.folder}/${chip.title}`
                      : `${chip.title} (${chip.slug})`;
              return (
                <li key={chipKey(chip)}>
                  <Chip
                    className="chat-context-chip"
                    data-kind={chip.kind}
                    title={chipReference(chip, disambiguate)}
                    icon={<Icon icon={chip.kind === "channel" ? MessagesSquare : BookOpen} size="sm" />}
                    removeLabel={t("composer.removeContext", { label })}
                    onRemove={() => removeChip(chip)}
                  >
                    {label}
                  </Chip>
                </li>
              );
            })}
          </ul>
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
        <textarea
          ref={field}
          className="chat-composer__field"
          rows={1}
          value={text}
          placeholder={placeholder}
          aria-label={label ?? placeholder}
          aria-autocomplete="list"
          aria-controls={open ? list : undefined}
          aria-activedescendant={open && options.length > 0 ? `${list}-${selected}` : undefined}
          onChange={(event) => {
            const nextValue = event.target.value;
            const nextCaret = event.target.selectionStart;
            change(nextValue);
            setCaret(nextCaret);
            setDismissed(null);
            setActive(0);
            if (!wikiRequested && pickerTriggerAt(nextValue, nextCaret)?.kind === "wiki") {
              setWikiRequested(true);
            }
          }}
          onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
          onKeyDown={onKeyDown}
          onPaste={files.onPaste}
        />
        <div className="chat-composer__row">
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
          <button
            type="button"
            className="chat-icon-button"
            aria-label={t("composer.call")}
            onMouseDown={(event) => event.preventDefault()}
            onClick={callSomeone}
          >
            <Icon icon={AtSign} size="sm" />
          </button>
          <button
            type="button"
            className="chat-icon-button chat-composer__extra"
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
              <button
                type="button"
                className="chat-icon-button chat-composer__extra"
                aria-label={t("mark.emoji")}
              >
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
      {/* Only into an empty field: one never lands in, or over, what the person wrote. */}
      {text.trim() === "" && chips.length === 0 && starters.length > 0 && (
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
    </div>
  );
}
