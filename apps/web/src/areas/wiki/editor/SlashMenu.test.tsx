import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, fireEvent, render, within } from "@testing-library/react";
import { List, Pilcrow, Table } from "lucide-react";
import { createRef } from "react";
import { LocaleProvider } from "../../../i18n/react.tsx";
import { memoryStore } from "../../../platform/storage.ts";
import { SlashMenu, type SlashMenuItem } from "./SlashMenu.tsx";
import { filterSlash, type SlashId, type SlashItem, type SlashPlace } from "./slash.ts";

const INITIAL_WIDTH = window.innerWidth;
const INITIAL_HEIGHT = window.innerHeight;

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: height, configurable: true });
}

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  };
}

function requireSlashItem(id: SlashId, place: SlashPlace): SlashItem {
  const found = filterSlash("", () => "", place).find((each) => each.id === id);
  if (found === undefined) throw new Error(`Missing slash item: ${id}`);
  return found;
}

const ITEMS: SlashMenuItem[] = [
  {
    kind: "slash",
    item: requireSlashItem("text", "text"),
    label: "Text",
    description: "Plain paragraph",
    icon: Pilcrow,
  },
  {
    kind: "slash",
    item: requireSlashItem("bullet", "text"),
    label: "Bulleted list",
    description: "Simple list",
    icon: List,
  },
  {
    kind: "slash",
    item: requireSlashItem("table", "text"),
    label: "Table",
    description: "Insert a table",
    icon: Table,
  },
];

const TABLE_ITEMS: SlashMenuItem[] = [
  {
    kind: "slash",
    item: requireSlashItem("rowBelow", "tableBody"),
    label: "Add row below",
    description: "Insert row",
    icon: Table,
  },
];

afterEach(() => {
  setViewport(INITIAL_WIDTH, INITIAL_HEIGHT);
});

describe("SlashMenu", () => {
  test("flips above anchor when near the bottom edge of the viewport", () => {
    setViewport(1024, 600);
    const containerRef = createRef<HTMLDivElement>();
    const menuRef = createRef<HTMLDivElement>();
    const containerRect = makeRect(100, 50, 800, 600);
    let menuHeight = 220;
    const originalGetRect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (this: Element) {
      if (this === containerRef.current) return containerRect;
      if (this === menuRef.current) return makeRect(0, 0, 280, menuHeight);
      return originalGetRect.call(this);
    };

    try {
      const anchor = { left: 160, top: 540, bottom: 560 };
      const view = render(
        <LocaleProvider initial="en" store={memoryStore()}>
          <div ref={containerRef} />
        </LocaleProvider>,
      );
      view.rerender(
        <LocaleProvider initial="en" store={memoryStore()}>
          <div ref={containerRef}>
            <SlashMenu
              place="text"
              items={ITEMS}
              active={0}
              anchor={anchor}
              containerRef={containerRef}
              menuRef={menuRef}
              onActiveChange={() => {}}
              onSelect={() => {}}
            />
          </div>
        </LocaleProvider>,
      );

      const listbox = view.getByRole("listbox", { name: "Turn into" });
      const top = Number.parseFloat(listbox.style.top);
      expect(top).toBeLessThan(anchor.top - containerRect.top);
      expect(containerRect.top + top + 220).toBeLessThanOrEqual(600);
      expect(top).toBe(540 - 220 - 6 - containerRect.top);

      menuHeight = 90;
      view.rerender(
        <LocaleProvider initial="en" store={memoryStore()}>
          <div ref={containerRef}>
            <SlashMenu
              place="text"
              items={ITEMS.slice(0, 1)}
              active={0}
              anchor={anchor}
              containerRef={containerRef}
              menuRef={menuRef}
              onActiveChange={() => {}}
              onSelect={() => {}}
            />
          </div>
        </LocaleProvider>,
      );

      expect(Number.parseFloat(listbox.style.top)).toBe(540 - 90 - 6 - containerRect.top);
    } finally {
      Element.prototype.getBoundingClientRect = originalGetRect;
    }
  });

  test("clamps horizontally when near the right edge and re-clamps on window resize", () => {
    setViewport(500, 768);
    const containerRef = createRef<HTMLDivElement>();
    const menuRef = createRef<HTMLDivElement>();
    const containerRect = makeRect(20, 40, 460, 600);
    const originalGetRect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (this: Element) {
      if (this === containerRef.current) return containerRect;
      if (this === menuRef.current) return makeRect(0, 0, 280, 200);
      return originalGetRect.call(this);
    };

    try {
      const anchor = { left: 450, top: 100, bottom: 120 };
      const view = render(
        <LocaleProvider initial="en" store={memoryStore()}>
          <div ref={containerRef} />
        </LocaleProvider>,
      );
      view.rerender(
        <LocaleProvider initial="en" store={memoryStore()}>
          <div ref={containerRef}>
            <SlashMenu
              place="text"
              items={ITEMS}
              active={0}
              anchor={anchor}
              containerRef={containerRef}
              menuRef={menuRef}
              onActiveChange={() => {}}
              onSelect={() => {}}
            />
          </div>
        </LocaleProvider>,
      );

      const listbox = view.getByRole("listbox", { name: "Turn into" });
      const left = Number.parseFloat(listbox.style.left);
      expect(containerRect.left + left + 280).toBeLessThanOrEqual(500);
      expect(left).toBe(500 - 280 - 8 - containerRect.left);

      act(() => {
        setViewport(900, 768);
        window.dispatchEvent(new Event("resize"));
      });
      expect(Number.parseFloat(listbox.style.left)).toBe(anchor.left - containerRect.left);
    } finally {
      Element.prototype.getBoundingClientRect = originalGetRect;
    }
  });

  test("preserves category headings, aria attributes, hover active updates, and mousedown selection", () => {
    const onSelect = mock(() => {});
    const onActiveChange = mock(() => {});
    const containerRef = createRef<HTMLDivElement>();
    const menuRef = createRef<HTMLDivElement>();

    const view = render(
      <LocaleProvider initial="en" store={memoryStore()}>
        <div ref={containerRef}>
          <SlashMenu
            place="text"
            items={ITEMS}
            active={1}
            anchor={{ left: 40, top: 80, bottom: 100 }}
            containerRef={containerRef}
            menuRef={menuRef}
            onActiveChange={onActiveChange}
            onSelect={onSelect}
          />
        </div>
      </LocaleProvider>,
    );

    const listbox = view.getByRole("listbox", { name: "Turn into" });
    expect(within(listbox).getByText("Text", { selector: ".wiki-menu__group" })).toBeDefined();
    expect(within(listbox).getByText("Lists", { selector: ".wiki-menu__group" })).toBeDefined();
    expect(within(listbox).getByText("Media & tables", { selector: ".wiki-menu__group" })).toBeDefined();

    const options = within(listbox).getAllByRole("option");
    expect(options).toHaveLength(3);
    expect(options[1]?.getAttribute("aria-selected")).toBe("true");
    expect(options[0]?.getAttribute("aria-selected")).toBe("false");
    expect(options[0]?.getAttribute("aria-label")).toBe("Text");
    expect(options[0]?.getAttribute("aria-describedby")).toBe("wiki-slash-desc-text");
    expect(document.getElementById("wiki-slash-desc-text")?.textContent).toBe("Plain paragraph");

    fireEvent.mouseEnter(options[2] as HTMLElement);
    expect(onActiveChange).toHaveBeenCalledWith(2);

    const downEvent = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    options[2]?.dispatchEvent(downEvent);
    expect(downEvent.defaultPrevented).toBe(true);
    expect(onSelect).toHaveBeenCalledWith(ITEMS[2]);

    view.rerender(
      <LocaleProvider initial="en" store={memoryStore()}>
        <div ref={containerRef}>
          <SlashMenu
            place="tableBody"
            items={TABLE_ITEMS}
            active={0}
            anchor={{ left: 40, top: 80, bottom: 100 }}
            containerRef={containerRef}
            menuRef={menuRef}
            onActiveChange={onActiveChange}
            onSelect={onSelect}
          />
        </div>
      </LocaleProvider>,
    );

    const tableListbox = view.getByRole("listbox", { name: "Change the table" });
    expect(tableListbox.querySelector(".wiki-menu__group")).toBeNull();
  });
});
