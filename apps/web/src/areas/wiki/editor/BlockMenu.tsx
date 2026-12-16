// Contextual action menu opened from the lateral drag handle of a wiki block: convert block
// type (including toggle), duplicate, move up/down among siblings, or safely delete.
import { Icon } from "@vanr/ui";
import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  Code,
  Copy,
  Heading1,
  Heading2,
  Heading3,
  List,
  ListChecks,
  ListOrdered,
  type LucideIcon,
  Pilcrow,
  Quote,
  Trash2,
} from "lucide-react";
import { type RefObject, useEffect, useLayoutEffect, useState } from "react";
import { useMessages } from "../../../i18n/react.tsx";
import type { BlockTarget, TurnIntoKind } from "./blockOps.ts";

type BlockMenuProps = {
  target: BlockTarget;
  anchor: { left: number; top: number };
  containerRef: RefObject<HTMLDivElement | null>;
  menuRef: RefObject<HTMLDivElement | null>;
  onTurnInto: (kind: TurnIntoKind) => void;
  onDuplicate: () => void;
  onMove: (direction: "up" | "down") => void;
  onDelete: () => void;
  onClose: () => void;
};

type BlockTurnOption = {
  kind: TurnIntoKind;
  labelKey:
    | "slash.text"
    | "slash.h1"
    | "slash.h2"
    | "slash.h3"
    | "slash.bullet"
    | "slash.ordered"
    | "slash.task"
    | "slash.quote"
    | "slash.code"
    | "block.toggle";
  icon: LucideIcon;
};

const BLOCK_TURN_OPTIONS: readonly BlockTurnOption[] = [
  { kind: "paragraph", labelKey: "slash.text", icon: Pilcrow },
  { kind: "h1", labelKey: "slash.h1", icon: Heading1 },
  { kind: "h2", labelKey: "slash.h2", icon: Heading2 },
  { kind: "h3", labelKey: "slash.h3", icon: Heading3 },
  { kind: "bullet", labelKey: "slash.bullet", icon: List },
  { kind: "ordered", labelKey: "slash.ordered", icon: ListOrdered },
  { kind: "task", labelKey: "slash.task", icon: ListChecks },
  { kind: "quote", labelKey: "slash.quote", icon: Quote },
  { kind: "code", labelKey: "slash.code", icon: Code },
  { kind: "toggle", labelKey: "block.toggle", icon: ChevronRight },
];

const VIEWPORT_PAD = 8;

export function BlockMenu({
  target,
  anchor,
  containerRef,
  menuRef,
  onTurnInto,
  onDuplicate,
  onMove,
  onDelete,
  onClose,
}: BlockMenuProps) {
  const t = useMessages("wiki");
  const [position, setPosition] = useState(anchor);

  useEffect(() => {
    const first = menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
    if (first !== null && first !== undefined) first.focus();
    else menuRef.current?.focus();
  }, [menuRef]);

  useLayoutEffect(() => {
    const el = menuRef.current;
    const container = containerRef.current?.getBoundingClientRect();
    if (!el || !container) {
      setPosition(anchor);
      return;
    }
    const rect = el.getBoundingClientRect();
    const width = rect.width > 0 ? rect.width : 240;
    const height = rect.height > 0 ? rect.height : 320;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const viewportLeft = container.left + anchor.left;
    const viewportTop = container.top + anchor.top;
    const clampedLeft = Math.max(
      VIEWPORT_PAD,
      Math.min(Math.max(VIEWPORT_PAD, vw - width - VIEWPORT_PAD), viewportLeft),
    );
    const clampedTop = Math.max(
      VIEWPORT_PAD,
      Math.min(Math.max(VIEWPORT_PAD, vh - height - VIEWPORT_PAD), viewportTop),
    );
    setPosition({ left: clampedLeft - container.left, top: clampedTop - container.top });
  }, [anchor, containerRef, menuRef]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = [
      ...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []),
    ];
    if (items.length === 0) return;
    event.preventDefault();
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const delta = event.key === "ArrowDown" ? 1 : -1;
    const next = current === -1 ? 0 : (current + delta + items.length) % items.length;
    items[next]?.focus();
  };

  return (
    <div
      ref={menuRef}
      className="wiki-block-menu"
      role="menu"
      aria-label={t("block.menu")}
      tabIndex={-1}
      style={position}
      onKeyDown={handleKeyDown}
    >
      <div className="wiki-block-menu__section">
        <button type="button" role="menuitem" className="wiki-block-menu__item" onClick={onDuplicate}>
          <Icon icon={Copy} />
          <span>{t("block.duplicate")}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="wiki-block-menu__item"
          disabled={!target.canMoveUp}
          onClick={() => onMove("up")}
        >
          <Icon icon={ArrowUp} />
          <span>{t("block.moveUp")}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="wiki-block-menu__item"
          disabled={!target.canMoveDown}
          onClick={() => onMove("down")}
        >
          <Icon icon={ArrowDown} />
          <span>{t("block.moveDown")}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="wiki-block-menu__item wiki-block-menu__item--danger"
          onClick={onDelete}
        >
          <Icon icon={Trash2} />
          <span>{t("block.delete")}</span>
        </button>
      </div>

      {target.canTurnInto && (
        <>
          <hr className="wiki-block-menu__sep" />
          <fieldset className="wiki-block-menu__group" aria-label={t("block.turnInto")}>
            <div className="wiki-block-menu__heading" aria-hidden="true">
              {t("block.turnInto")}
            </div>
            <div className="wiki-block-menu__grid">
              {BLOCK_TURN_OPTIONS.map((option) => (
                <button
                  key={option.kind}
                  type="button"
                  role="menuitem"
                  className="wiki-block-menu__item"
                  data-active={target.kind === option.kind || undefined}
                  disabled={!target.allowedTurnInto.has(option.kind)}
                  onClick={() => onTurnInto(option.kind)}
                >
                  <Icon icon={option.icon} />
                  <span>{t(option.labelKey)}</span>
                </button>
              ))}
            </div>
          </fieldset>
        </>
      )}
    </div>
  );
}
