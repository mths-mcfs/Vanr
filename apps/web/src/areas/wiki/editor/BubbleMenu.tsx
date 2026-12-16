// Floating selection toolbar for the wiki editor. In edit mode, offers inline formatting (bold,
// italic, strikethrough, inline code, highlight), a safe URL link editor, compact block conversion
// ("Turn into"), and commenting on the selection. In read-only mode, shows only the comment button.
import { Button, Icon } from "@vanr/ui";
import {
  Bold,
  Check,
  ChevronDown,
  Code,
  Heading1,
  Heading2,
  Heading3,
  Highlighter,
  Italic,
  Link2,
  List,
  ListChecks,
  ListOrdered,
  type LucideIcon,
  MessageSquarePlus,
  Pilcrow,
  Quote,
  Strikethrough,
  Unlink,
} from "lucide-react";
import { type FormEvent, type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useMessages } from "../../../i18n/react.tsx";
import type { InlineMarkKind, SelectionFormatState, TurnIntoKind } from "./blockOps.ts";

export type SelectionRect = {
  left: number;
  right: number;
  top: number;
  bottom: number;
};

type BubbleMenuProps = {
  editable: boolean;
  selection: SelectionFormatState;
  anchorRect: SelectionRect;
  containerRef: RefObject<HTMLDivElement | null>;
  bubbleRef: RefObject<HTMLDivElement | null>;
  canComment: boolean;
  onToggleMark: (kind: InlineMarkKind) => void;
  onApplyLink: (href: string, range: { from: number; to: number }) => { ok: boolean };
  onRemoveLink: (range: { from: number; to: number }) => void;
  onTurnInto: (kind: TurnIntoKind, range: { from: number; to: number }) => void;
  onComment?: () => void;
  onDismiss: () => void;
};

const VIEWPORT_PAD = 8;
const VERTICAL_GAP = 8;

type BubbleTurnOption = {
  kind: Exclude<TurnIntoKind, "toggle">;
  labelKey:
    | "slash.text"
    | "slash.h1"
    | "slash.h2"
    | "slash.h3"
    | "slash.bullet"
    | "slash.ordered"
    | "slash.task"
    | "slash.quote"
    | "slash.code";
  icon: LucideIcon;
};

const BUBBLE_TURN_OPTIONS: readonly BubbleTurnOption[] = [
  { kind: "paragraph", labelKey: "slash.text", icon: Pilcrow },
  { kind: "h1", labelKey: "slash.h1", icon: Heading1 },
  { kind: "h2", labelKey: "slash.h2", icon: Heading2 },
  { kind: "h3", labelKey: "slash.h3", icon: Heading3 },
  { kind: "bullet", labelKey: "slash.bullet", icon: List },
  { kind: "ordered", labelKey: "slash.ordered", icon: ListOrdered },
  { kind: "task", labelKey: "slash.task", icon: ListChecks },
  { kind: "quote", labelKey: "slash.quote", icon: Quote },
  { kind: "code", labelKey: "slash.code", icon: Code },
];

const INLINE_ACTIONS: readonly {
  kind: InlineMarkKind;
  labelKey: "bubble.bold" | "bubble.italic" | "bubble.strike" | "bubble.code" | "bubble.highlight";
  icon: LucideIcon;
}[] = [
  { kind: "strong", labelKey: "bubble.bold", icon: Bold },
  { kind: "emphasis", labelKey: "bubble.italic", icon: Italic },
  { kind: "strike_through", labelKey: "bubble.strike", icon: Strikethrough },
  { kind: "inlineCode", labelKey: "bubble.code", icon: Code },
  { kind: "highlight", labelKey: "bubble.highlight", icon: Highlighter },
];

function computeClampedPosition(
  anchor: SelectionRect,
  container: DOMRect | undefined,
  width: number,
  height: number,
): { left: number; top: number } {
  const vw = typeof window !== "undefined" ? window.innerWidth : 1024;
  const vh = typeof window !== "undefined" ? window.innerHeight : 768;
  const desiredLeft = (anchor.left + anchor.right) / 2 - width / 2;
  const maxLeft = Math.max(VIEWPORT_PAD, vw - width - VIEWPORT_PAD);
  const clampedViewportLeft = Math.max(VIEWPORT_PAD, Math.min(maxLeft, desiredLeft));

  const aboveTop = anchor.top - height - VERTICAL_GAP;
  let clampedViewportTop: number;
  if (aboveTop >= VIEWPORT_PAD) {
    clampedViewportTop = aboveTop;
  } else {
    const belowTop = anchor.bottom + VERTICAL_GAP;
    const maxTop = Math.max(VIEWPORT_PAD, vh - height - VIEWPORT_PAD);
    clampedViewportTop = Math.max(VIEWPORT_PAD, Math.min(maxTop, belowTop));
  }

  return {
    left: clampedViewportLeft - (container?.left ?? 0),
    top: clampedViewportTop - (container?.top ?? 0),
  };
}

export function BubbleMenu({
  editable,
  selection,
  anchorRect,
  containerRef,
  bubbleRef,
  canComment,
  onToggleMark,
  onApplyLink,
  onRemoveLink,
  onTurnInto,
  onComment,
  onDismiss,
}: BubbleMenuProps) {
  const t = useMessages("wiki");
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState("");
  const [linkError, setLinkError] = useState(false);
  const [linkRange, setLinkRange] = useState<{ from: number; to: number }>({
    from: selection.from,
    to: selection.to,
  });
  const [turnIntoOpen, setTurnIntoOpen] = useState(false);
  const linkInputRef = useRef<HTMLInputElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number }>(() =>
    computeClampedPosition(
      anchorRect,
      containerRef.current?.getBoundingClientRect(),
      editable ? 360 : 200,
      40,
    ),
  );

  // Reset open sub-controls if the user moves the selection to a different range.
  useEffect(() => {
    setTurnIntoOpen(false);
    if (linkOpen && (linkRange.from !== selection.from || linkRange.to !== selection.to)) {
      setLinkOpen(false);
      setLinkError(false);
    }
  }, [selection.from, selection.to, linkOpen, linkRange.from, linkRange.to]);

  useEffect(() => {
    if (linkOpen) linkInputRef.current?.focus();
  }, [linkOpen]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-clamp menu position when inline link form or turn-into popover changes size.
  useLayoutEffect(() => {
    const updatePosition = () => {
      const el = bubbleRef.current;
      const measured = el?.getBoundingClientRect();
      const width = measured && measured.width > 0 ? measured.width : editable ? 360 : 200;
      const height = measured && measured.height > 0 ? measured.height : 40;
      setPosition(
        computeClampedPosition(anchorRect, containerRef.current?.getBoundingClientRect(), width, height),
      );
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    return () => window.removeEventListener("resize", updatePosition);
  }, [anchorRect, bubbleRef, containerRef, editable, linkOpen, linkError, turnIntoOpen]);

  // Read-only mode: render only the comment trigger when available.
  if (!editable) {
    if (!canComment || onComment === undefined) return null;
    return (
      <div ref={bubbleRef} className="wiki-selection" style={position}>
        <Button
          size="sm"
          variant="ghost"
          icon={<Icon icon={MessageSquarePlus} />}
          onMouseDown={(event) => event.preventDefault()}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              onDismiss();
            }
          }}
          onClick={onComment}
        >
          {t("comments.onSelection")}
        </Button>
      </div>
    );
  }

  const activeTurnOption = BUBBLE_TURN_OPTIONS.find((opt) => opt.kind === selection.blockKind);
  const inlineDisabled = selection.inToggleSummary;

  const openLinkEditor = () => {
    setTurnIntoOpen(false);
    setLinkRange({ from: selection.from, to: selection.to });
    setLinkUrl(selection.linkHref ?? "");
    setLinkError(false);
    setLinkOpen(true);
  };

  const submitLink = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = linkUrl.trim();
    if (trimmed === "" && selection.marks.link) {
      onRemoveLink(linkRange);
      setLinkOpen(false);
      setLinkError(false);
      return;
    }
    const result = onApplyLink(linkUrl, linkRange);
    if (!result.ok) {
      setLinkError(true);
      linkInputRef.current?.focus();
      return;
    }
    setLinkOpen(false);
    setLinkError(false);
  };

  const removeLink = () => {
    onRemoveLink(linkRange);
    setLinkOpen(false);
    setLinkError(false);
  };

  return (
    <div
      ref={bubbleRef}
      className="wiki-bubble"
      role="toolbar"
      aria-label={t("bubble.label")}
      style={position}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        if (linkOpen) {
          setLinkOpen(false);
          setLinkError(false);
        } else if (turnIntoOpen) {
          setTurnIntoOpen(false);
        } else {
          onDismiss();
        }
      }}
    >
      <div className="wiki-bubble__row">
        {selection.canTurnInto && (
          <>
            <button
              type="button"
              className="wiki-bubble__btn wiki-bubble__turn"
              aria-label={t("bubble.turnInto")}
              aria-haspopup="menu"
              aria-expanded={turnIntoOpen}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                setLinkOpen(false);
                setLinkError(false);
                setTurnIntoOpen((open) => !open);
              }}
            >
              <span>{t(activeTurnOption?.labelKey ?? "slash.text")}</span>
              <Icon icon={ChevronDown} />
            </button>
            <span className="wiki-bubble__sep" aria-hidden="true" />
          </>
        )}

        {INLINE_ACTIONS.map(({ kind, labelKey, icon }) => (
          <button
            key={kind}
            type="button"
            className="wiki-bubble__btn"
            aria-label={t(labelKey)}
            title={t(labelKey)}
            aria-pressed={selection.marks[kind]}
            disabled={inlineDisabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onToggleMark(kind)}
          >
            <Icon icon={icon} />
          </button>
        ))}

        <button
          type="button"
          className="wiki-bubble__btn"
          aria-label={t("bubble.link")}
          title={t("bubble.link")}
          aria-pressed={selection.marks.link}
          aria-expanded={linkOpen}
          disabled={inlineDisabled}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            if (linkOpen) {
              setLinkOpen(false);
              setLinkError(false);
            } else {
              openLinkEditor();
            }
          }}
        >
          <Icon icon={Link2} />
        </button>

        {canComment && onComment !== undefined && (
          <>
            <span className="wiki-bubble__sep" aria-hidden="true" />
            <button
              type="button"
              className="wiki-bubble__btn"
              aria-label={t("comments.onSelection")}
              title={t("comments.onSelection")}
              onMouseDown={(event) => event.preventDefault()}
              onClick={onComment}
            >
              <Icon icon={MessageSquarePlus} />
            </button>
          </>
        )}
      </div>

      {turnIntoOpen && selection.canTurnInto && (
        <div
          className="wiki-bubble__popover wiki-bubble__turn-list"
          role="menu"
          aria-label={t("bubble.turnInto")}
        >
          {BUBBLE_TURN_OPTIONS.map((option) => (
            <button
              key={option.kind}
              type="button"
              role="menuitem"
              className="wiki-bubble__menu-item"
              data-active={selection.blockKind === option.kind || undefined}
              disabled={!selection.allowedTurnInto.has(option.kind)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                onTurnInto(option.kind, { from: selection.from, to: selection.to });
                setTurnIntoOpen(false);
              }}
            >
              <Icon icon={option.icon} />
              <span>{t(option.labelKey)}</span>
            </button>
          ))}
        </div>
      )}

      {linkOpen && (
        <form className="wiki-bubble__popover wiki-bubble__link-form" onSubmit={submitLink} noValidate>
          <div className="wiki-bubble__link-row">
            <input
              ref={linkInputRef}
              type="text"
              className="wiki-bubble__link-input"
              aria-label={t("bubble.linkUrl")}
              placeholder={t("bubble.linkPlaceholder")}
              aria-invalid={linkError || undefined}
              value={linkUrl}
              onChange={(event) => {
                setLinkUrl(event.target.value);
                if (linkError) setLinkError(false);
              }}
            />
            <button
              type="submit"
              className="wiki-bubble__btn"
              aria-label={t("bubble.linkApply")}
              title={t("bubble.linkApply")}
            >
              <Icon icon={Check} />
            </button>
            {selection.marks.link && (
              <button
                type="button"
                className="wiki-bubble__btn"
                aria-label={t("bubble.linkRemove")}
                title={t("bubble.linkRemove")}
                onClick={removeLink}
              >
                <Icon icon={Unlink} />
              </button>
            )}
          </div>
          {linkError && (
            <p className="wiki-bubble__error" role="alert">
              {t("bubble.linkInvalid")}
            </p>
          )}
        </form>
      )}
    </div>
  );
}
