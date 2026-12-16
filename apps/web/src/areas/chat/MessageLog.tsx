// The conversation's history as a virtual list: only the messages near the screen are mounted. It stays
// at the end while the person is there, keeps the reading place when older messages load (they enter at
// the start), and opens at a "New" line above the first message the person hadn't read. New messages that
// arrive while the person reads further up are counted in a shortcut back to the end. Virtualizing needs
// a laid-out scroller: where nothing has a size (a DOM without layout), every row is simply mounted.
import type { Message } from "@vanr/contract";
import { Icon } from "@vanr/ui";
import { ArrowDown } from "lucide-react";
import {
  memo,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Virtualizer, type VirtualizerHandle } from "virtua";
import { useMessages } from "../../i18n/react.tsx";
import { useConversation } from "./context.tsx";
import { scrollToEnd, setScrollPrepending, syncScrollOwner } from "./hooks.ts";

/** Two messages of one author closer than this read as one. */
const RUN_OF_MESSAGES_MS = 5 * 60_000;
/** How far from the end still counts as being at the end. */
export const NEAR_END_PX = 48;
/** Height mounted above and below the screen, so fast scrolling shows no gap. */
const BUFFER_PX = 1200;
/** How long a message the person was taken to stays marked. */
const FLASH_MS = 2000;

export const dayKey = (iso: string) => {
  const date = new Date(iso);
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
};

/**
 * The first unread message: walking back from the end, the `unread`-th message someone else wrote (the
 * server's count leaves out the person's own). null without unread messages, or when they aren't loaded.
 */
export function firstUnreadId(messages: readonly Message[], me: string, unread: number): string | null {
  if (unread <= 0) return null;
  let seen = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message === undefined || message.local !== undefined) continue;
    if (message.author.type === "person" && message.author.id === me) continue;
    seen += 1;
    if (seen === unread) return message.id;
  }
  return null;
}

export type Row =
  | { kind: "day"; key: string; iso: string }
  | { kind: "new"; key: string }
  | { kind: "message"; key: string; message: Message; continued: boolean };

/** The rows drawn: a day label where the day changes, the "New" line, and each message. */
export function rowsOf(messages: readonly Message[], newFrom: string | null): Row[] {
  const rows: Row[] = [];
  messages.forEach((message, index) => {
    const previous = messages[index - 1];
    const newDay = previous === undefined || dayKey(previous.createdAt) !== dayKey(message.createdAt);
    const fresh = message.id === newFrom;
    if (newDay) rows.push({ kind: "day", key: `day-${message.id}`, iso: message.createdAt });
    if (fresh) rows.push({ kind: "new", key: "new" });
    const continued =
      !newDay &&
      !fresh &&
      previous !== undefined &&
      previous.author.id === message.author.id &&
      previous.author.type === message.author.type &&
      previous.meta.retracted === undefined &&
      previous.deletedAt == null &&
      Date.parse(message.createdAt) - Date.parse(previous.createdAt) < RUN_OF_MESSAGES_MS;
    rows.push({ kind: "message", key: message.id, message, continued });
  });
  return rows;
}

export type PrependAnchor = {
  firstId: string | undefined;
  scrollHeight: number;
  scrollTop: number;
};

export const MessageLog = memo(function MessageLog({
  messages,
  unreadAtOpen,
  scroller,
  atEnd,
  prepending,
  prependSnapshot,
  focus,
  label,
  hasHeader = false,
  renderDay,
  renderMessage,
}: {
  messages: readonly Message[];
  /** The conversation's unread count when it opened. */
  unreadAtOpen: number;
  /** The scrolling element the list lives in, with what comes before and after it. */
  scroller: RefObject<HTMLDivElement | null>;
  /** Whether the person is at the end; the scroller's owner keeps it current. */
  atEnd: RefObject<boolean>;
  /** Set while older messages are being added at the start. */
  prepending: RefObject<boolean>;
  /** Live scroll geometry captured at the exact moment an older-page load started. */
  prependSnapshot?: RefObject<PrependAnchor | null>;
  /** A message to bring on screen (a recap's source); `at` changes on every request. */
  focus: { id: string; at: number } | null;
  label: string;
  /** Whether a leading element (such as the older-messages button) sits before the log in `scroller`. */
  hasHeader?: boolean;
  renderDay: (iso: string) => ReactNode;
  renderMessage: (message: Message, continued: boolean) => ReactNode;
}) {
  const t = useMessages("chat");
  const { me } = useConversation();
  const list = useRef<VirtualizerHandle>(null);
  const log = useRef<HTMLDivElement>(null);
  const [startMargin, setStartMargin] = useState(0);
  // The "New" line is decided once, with the first messages: after that the conversation was read.
  const [newFrom, setNewFrom] = useState<string | null | undefined>(undefined);
  const [unseen, setUnseen] = useState(0);
  const [flash, setFlash] = useState<string | null>(null);
  const [virtual, setVirtual] = useState(false);
  const rows = useMemo(() => rowsOf(messages, newFrom ?? null), [messages, newFrom]);

  useEffect(() => {
    if (newFrom !== undefined || messages.length === 0) return;
    setNewFrom(firstUnreadId(messages, me.userId, unreadAtOpen));
  }, [messages, newFrom, me.userId, unreadAtOpen]);

  // Read before the first paint: a scroller with a height can hold a virtual list.
  useLayoutEffect(() => {
    if ((scroller.current?.clientHeight ?? 0) > 0) setVirtual(true);
  }, [scroller]);

  // What sits before the list in the same scroller (the button for older messages) pushes it down: the log's
  // place within the scroller's content, whatever element positions them. Only needed for virtualization.
  useLayoutEffect(() => {
    if (!virtual) return;
    const element = log.current;
    const box = scroller.current;
    if (element === null || box === null) return;
    const measure = () => {
      const top = element.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
      setStartMargin((current) => (current === top ? current : top));
    };
    measure();
    const before = hasHeader ? element.previousElementSibling : null;
    if (before === null) return;
    const observer = new ResizeObserver(measure);
    observer.observe(before);
    return () => observer.disconnect();
  }, [scroller, virtual, hasHeader]);

  const toEnd = useCallback(() => scrollToEnd(scroller.current), [scroller]);
  /** Brings a row on screen: by index in the virtual list, by its element otherwise. */
  const bring = useCallback(
    (index: number, align: "start" | "center") => {
      if (virtual) list.current?.scrollToIndex(index, { align });
      else
        log.current
          ?.querySelector(`[data-row="${rows[index]?.key ?? ""}"]`)
          ?.scrollIntoView({ block: align });
      syncScrollOwner(scroller.current);
    },
    [virtual, rows, scroller],
  );

  // Detect an older-page prepend even if the parent cleared `prepending` on `loadingOlder` before rows landed.
  const firstId = messages[0]?.id;
  const tailId = messages.at(-1)?.id;
  const prependAnchor = useRef<PrependAnchor | null>(null);
  const lastMetrics = useRef<{
    firstId: string | undefined;
    tailId: string | undefined;
    count: number;
    scrollHeight: number;
    scrollTop: number;
  } | null>(null);
  const prepended =
    lastMetrics.current !== null &&
    firstId !== undefined &&
    lastMetrics.current.firstId !== undefined &&
    firstId !== lastMetrics.current.firstId &&
    tailId !== undefined &&
    tailId === lastMetrics.current.tailId &&
    messages.length > lastMetrics.current.count;
  const shifting = prepending.current || prepended;
  useLayoutEffect(() => {
    const box = scroller.current;
    const count = messages.length;
    if (shifting) {
      setScrollPrepending(box, true);
      const anchor =
        prependSnapshot?.current ??
        prependAnchor.current ??
        (prepended && lastMetrics.current !== null
          ? {
              firstId: lastMetrics.current.firstId,
              scrollHeight: lastMetrics.current.scrollHeight,
              scrollTop: lastMetrics.current.scrollTop,
            }
          : null);
      if (anchor === null && box !== null) {
        prependAnchor.current = { firstId, scrollHeight: box.scrollHeight, scrollTop: box.scrollTop };
      } else if (anchor !== null && firstId !== anchor.firstId) {
        if (!virtual && box !== null) {
          const delta = box.scrollHeight - anchor.scrollHeight;
          if (delta > 0) box.scrollTop = anchor.scrollTop + delta;
        }
        syncScrollOwner(box);
        prependAnchor.current = null;
        if (prependSnapshot !== undefined) prependSnapshot.current = null;
        setScrollPrepending(box, false);
      } else if (anchor !== null && firstId === anchor.firstId && box !== null) {
        anchor.scrollHeight = box.scrollHeight;
        anchor.scrollTop = box.scrollTop;
      }
    } else {
      prependAnchor.current = null;
      if (prependSnapshot !== undefined) prependSnapshot.current = null;
      setScrollPrepending(box, false);
    }
    if (box !== null) {
      lastMetrics.current = {
        firstId,
        tailId,
        count,
        scrollHeight: box.scrollHeight,
        scrollTop: box.scrollTop,
      };
    }
  }, [scroller, shifting, prepended, firstId, tailId, messages, virtual, prependSnapshot]);

  // The first place: the "New" line near the top of the screen, else the end.
  const placed = useRef(false);
  useLayoutEffect(() => {
    if (placed.current || newFrom === undefined) return;
    placed.current = true;
    const index = rows.findIndex((row) => row.kind === "new");
    if (index > 0) {
      atEnd.current = false;
      bring(index, "start");
    } else toEnd();
  }, [newFrom, rows, atEnd, bring, toEnd]);

  // A message that arrives while the person reads further up is counted, unless it is their own.
  const last = messages.at(-1);
  const lastId = useRef(last?.id);
  useLayoutEffect(() => {
    if (last === undefined || last.id === lastId.current) return;
    lastId.current = last.id;
    const mine = last.author.type === "person" && last.author.id === me.userId;
    if (atEnd.current || mine) {
      if (mine) setScrollPrepending(scroller.current, false);
      atEnd.current = true;
      toEnd();
    } else setUnseen((count) => count + 1);
  }, [last, me.userId, scroller, atEnd, toEnd]);
  useEffect(() => {
    const element = scroller.current;
    if (element === null) return;
    const onScroll = () => {
      if (lastMetrics.current !== null) lastMetrics.current.scrollTop = element.scrollTop;
      if (prependAnchor.current !== null) prependAnchor.current.scrollTop = element.scrollTop;
      if (prependSnapshot?.current != null) prependSnapshot.current.scrollTop = element.scrollTop;
      if (element.scrollHeight - element.scrollTop - element.clientHeight < NEAR_END_PX) setUnseen(0);
    };
    element.addEventListener("scroll", onScroll, { passive: true });
    return () => element.removeEventListener("scroll", onScroll);
  }, [scroller, prependSnapshot]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new request moves the list.
  useEffect(() => {
    if (focus === null) return;
    const index = rows.findIndex((row) => row.kind === "message" && row.message.id === focus.id);
    if (index < 0) return;
    atEnd.current = false;
    bring(index, "center");
    setFlash(focus.id);
    const timer = setTimeout(() => setFlash(null), FLASH_MS);
    return () => clearTimeout(timer);
  }, [focus]);

  const drawn = rows.map((row) =>
    row.kind === "day" ? (
      <div key={row.key} data-row={row.key}>
        {renderDay(row.iso)}
      </div>
    ) : row.kind === "new" ? (
      <div key={row.key} data-row={row.key} className="chat-new">
        <span aria-hidden="true">{t("history.new")}</span>
        <span className="vr-visually-hidden">{t("history.newLine")}</span>
      </div>
    ) : (
      <div key={row.key} data-row={row.key} data-flash={flash === row.message.id || undefined}>
        {renderMessage(row.message, row.continued)}
      </div>
    ),
  );

  return (
    <div className="chat__log" role="log" aria-label={label} ref={log}>
      {virtual ? (
        <Virtualizer
          ref={list}
          scrollRef={scroller}
          startMargin={startMargin}
          shift={shifting}
          bufferSize={BUFFER_PX}
          // A message measured taller (an image, a card, a code block) must not leave the person short of the end.
          onResize={() => {
            if (atEnd.current && !shifting) toEnd();
          }}
        >
          {drawn}
        </Virtualizer>
      ) : (
        drawn
      )}
      {unseen > 0 && (
        <button
          type="button"
          className="chat-unseen"
          onClick={() => {
            setScrollPrepending(scroller.current, false);
            atEnd.current = true;
            setUnseen(0);
            toEnd();
          }}
        >
          <Icon icon={ArrowDown} size="sm" />
          {t("history.unseen", { count: unseen })}
        </button>
      )}
    </div>
  );
});
