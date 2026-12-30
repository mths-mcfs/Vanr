import { Icon } from "@vanr/ui";
import type { LucideIcon } from "lucide-react";
import { type RefObject, useLayoutEffect, useState } from "react";
import { useMessages } from "../../../i18n/react.tsx";
import { computeMenuPosition, type MentionMenuAnchor } from "./MentionMenu.tsx";
import type { SlashCategory, SlashItem, SlashPlace } from "./slash.ts";

export type SlashMenuItem = {
  kind: "slash";
  item: SlashItem;
  label: string;
  description: string;
  icon: LucideIcon;
};

export type SlashMenuProps = {
  place: SlashPlace;
  items: readonly SlashMenuItem[];
  active: number;
  anchor: MentionMenuAnchor;
  containerRef: RefObject<HTMLDivElement | null>;
  menuRef: RefObject<HTMLDivElement | null>;
  onActiveChange: (index: number) => void;
  onSelect: (item: SlashMenuItem) => void;
};

export function SlashMenu({
  place,
  items,
  active,
  anchor,
  containerRef,
  menuRef,
  onActiveChange,
  onSelect,
}: SlashMenuProps) {
  const t = useMessages("wiki");
  const [position, setPosition] = useState<{ left: number; top: number }>(() =>
    computeMenuPosition(anchor, containerRef.current?.getBoundingClientRect(), 280, 240),
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-clamp menu position whenever rendered item count changes height.
  useLayoutEffect(() => {
    const update = () => {
      const rect = menuRef.current?.getBoundingClientRect();
      const width = rect && rect.width > 0 ? rect.width : 280;
      const height = rect && rect.height > 0 ? rect.height : 240;
      setPosition(computeMenuPosition(anchor, containerRef.current?.getBoundingClientRect(), width, height));
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [anchor, containerRef, menuRef, items.length]);

  let lastCategory: SlashCategory | null = null;
  const showCategories = place === "text";

  return (
    <div
      ref={menuRef}
      className="wiki-menu"
      role="listbox"
      aria-label={t(place === "text" ? "slash.label" : "slash.table.label")}
      style={position}
    >
      {items.map((item, index) => {
        const categoryHeading =
          showCategories && item.item.category !== lastCategory ? item.item.category : null;
        lastCategory = item.item.category;
        const descId = `wiki-slash-desc-${item.item.id}`;
        return (
          <div key={`slash:${item.item.id}`} className="wiki-menu__entry" role="presentation">
            {categoryHeading !== null && (
              <div className="wiki-menu__group" role="presentation">
                {t(`slash.group.${categoryHeading}`)}
              </div>
            )}
            <button
              type="button"
              role="option"
              aria-selected={index === active}
              aria-label={item.label}
              aria-describedby={descId}
              className="wiki-menu__item"
              onMouseDown={(event) => {
                event.preventDefault();
                onSelect(item);
              }}
              onMouseEnter={() => onActiveChange(index)}
            >
              <Icon icon={item.icon} />
              <span className="wiki-menu__text">
                <span className="wiki-menu__title">{item.label}</span>
                <span id={descId} className="wiki-menu__desc">
                  {item.description}
                </span>
              </span>
            </button>
          </div>
        );
      })}
    </div>
  );
}
