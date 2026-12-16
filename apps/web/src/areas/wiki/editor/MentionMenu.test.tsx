import { describe, expect, mock, test } from "bun:test";
import { fireEvent, render, within } from "@testing-library/react";
import type { WikiMentionCandidate } from "@vanr/contract";
import { createRef } from "react";
import { LocaleProvider } from "../../../i18n/react.tsx";
import { memoryStore } from "../../../platform/storage.ts";
import {
  buildLinkMenuItems,
  buildMentionMenuItems,
  formatPageWikiLink,
  MentionMenu,
  type PageSummaryCandidate,
} from "./MentionMenu.tsx";

const PAGES: PageSummaryCandidate[] = [
  { slug: "runbook", title: "Runbook", folder: "Ops", altTitles: ["Ops Guide"], icon: "📘" },
  { slug: "notes-eng", title: "Notes", folder: "Eng", altTitles: [] },
  { slug: "notes-design", title: "Notes", folder: "Design", altTitles: [] },
  { slug: "glossary", title: "Glossary", folder: "", altTitles: ["Terms"] },
];

describe("formatPageWikiLink (F9 disambiguation)", () => {
  test("uses [[Title]] when the page title is unambiguous", () => {
    expect(formatPageWikiLink({ slug: "runbook", title: "Runbook" }, PAGES)).toBe("[[Runbook]]");
    expect(formatPageWikiLink({ slug: "runbook", title: "Runbook" }, PAGES, { embed: true })).toBe(
      "![[Runbook]]",
    );
  });

  test("uses [[slug|Title]] whenever duplicate titles exist", () => {
    expect(formatPageWikiLink({ slug: "notes-eng", title: "Notes" }, PAGES)).toBe("[[notes-eng|Notes]]");
    expect(formatPageWikiLink({ slug: "notes-design", title: "Notes" }, PAGES)).toBe(
      "[[notes-design|Notes]]",
    );
  });

  test("uses [[slug|Title]] on alias collision and preserves headings or custom labels", () => {
    const pages: PageSummaryCandidate[] = [
      ...PAGES,
      { slug: "terms-page", title: "Terms", folder: "", altTitles: [] },
    ];
    expect(formatPageWikiLink({ slug: "terms-page", title: "Terms" }, pages)).toBe("[[terms-page|Terms]]");
    expect(formatPageWikiLink({ slug: "notes-eng", title: "Notes" }, PAGES, { rest: "#Summary" })).toBe(
      "[[notes-eng#Summary|Notes]]",
    );
    expect(formatPageWikiLink({ slug: "notes-eng", title: "Notes" }, PAGES, { rest: "|Custom" })).toBe(
      "[[notes-eng|Custom]]",
    );
  });
});

describe("buildLinkMenuItems and buildMentionMenuItems", () => {
  test("ranks matching pages and appends Create subpage when no exact title matches", () => {
    const items = buildLinkMenuItems("Run", PAGES);
    expect(items.map((item) => item.kind)).toEqual(["page", "createSubpage"]);
    expect(items[0]).toMatchObject({ kind: "page", slug: "runbook", title: "Runbook" });
    expect(items[1]).toEqual({ kind: "createSubpage", title: "Run" });

    const exact = buildLinkMenuItems("Runbook", PAGES);
    expect(exact.some((item) => item.kind === "createSubpage")).toBe(false);
  });

  test("groups @ mention candidates by entity kind and offers subpage creation", () => {
    const candidates: WikiMentionCandidate[] = [
      { kind: "issue", id: "iss_1", label: "Fix sync", subtitle: "#42", href: "/workspace/w/issues/42" },
      {
        kind: "person",
        id: "usr_ana",
        label: "Ana",
        subtitle: "@ana",
        href: "/workspace/w/dm/person/usr_ana",
      },
      {
        kind: "page",
        id: "pg_runbook",
        slug: "runbook",
        label: "Runbook",
        folder: "Ops",
        icon: "📘",
        href: "/workspace/w/wiki/runbook",
      },
      { kind: "agent", id: "agt_1", label: "Scout", subtitle: "@scout", href: "/workspace/w/agents/agt_1" },
    ];
    const items = buildMentionMenuItems("New Topic", candidates, PAGES);
    expect(items.map((item) => (item.kind === "entity" ? item.candidate.kind : item.kind))).toEqual([
      "page",
      "person",
      "agent",
      "issue",
      "createSubpage",
    ]);
  });
});

describe("MentionMenu component", () => {
  test("renders grouped options, prevents blur on mousedown, and guards double-click while creating", () => {
    const onSelect = mock(() => {});
    const onActiveChange = mock(() => {});
    const containerRef = createRef<HTMLDivElement>();
    const menuRef = createRef<HTMLDivElement>();
    const items = buildMentionMenuItems(
      "Roadmap",
      [
        {
          kind: "person",
          id: "usr_ana",
          label: "Ana Costa",
          subtitle: "@ana",
          href: "/workspace/w/dm/person/usr_ana",
        },
        {
          kind: "agent",
          id: "agt_scout",
          label: "Scout",
          subtitle: "@scout",
          href: "/workspace/w/agents/agt_scout",
        },
      ],
      PAGES,
    );

    const view = render(
      <LocaleProvider initial="en" store={memoryStore()}>
        <div ref={containerRef}>
          <MentionMenu
            mode="mention"
            items={items}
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

    const listbox = view.getByRole("listbox", { name: "Mention or link" });
    expect(within(listbox).getByText("People")).toBeDefined();
    expect(within(listbox).getByText("Agents")).toBeDefined();
    const options = within(listbox).getAllByRole("option");
    expect(options).toHaveLength(3);
    expect(options[1]?.getAttribute("aria-selected")).toBe("true");

    const createOption = within(listbox).getByRole("option", { name: "Create subpage “Roadmap”" });
    const downEvent = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    createOption.dispatchEvent(downEvent);
    expect(downEvent.defaultPrevented).toBe(true);
    expect(onSelect).toHaveBeenCalledTimes(1);

    // While creating=true, subpage option is disabled and ignores repeat clicks.
    view.rerender(
      <LocaleProvider initial="en" store={memoryStore()}>
        <div ref={containerRef}>
          <MentionMenu
            mode="mention"
            items={items}
            active={2}
            creating
            anchor={{ left: 40, top: 80, bottom: 100 }}
            containerRef={containerRef}
            menuRef={menuRef}
            onActiveChange={onActiveChange}
            onSelect={onSelect}
          />
        </div>
      </LocaleProvider>,
    );
    const disabledCreate = within(listbox).getByRole("option", { name: "Create subpage “Roadmap”" });
    expect((disabledCreate as HTMLButtonElement).disabled).toBe(true);
    fireEvent.mouseDown(disabledCreate);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  test("shows searching and empty states cleanly", () => {
    const containerRef = createRef<HTMLDivElement>();
    const menuRef = createRef<HTMLDivElement>();
    const view = render(
      <LocaleProvider initial="en" store={memoryStore()}>
        <div ref={containerRef}>
          <MentionMenu
            mode="mention"
            items={[]}
            active={0}
            loading
            anchor={{ left: 20, top: 40, bottom: 60 }}
            containerRef={containerRef}
            menuRef={menuRef}
            onActiveChange={() => {}}
            onSelect={() => {}}
          />
        </div>
      </LocaleProvider>,
    );
    expect(view.getByText("Searching…")).toBeDefined();

    view.rerender(
      <LocaleProvider initial="en" store={memoryStore()}>
        <div ref={containerRef}>
          <MentionMenu
            mode="mention"
            items={[]}
            active={0}
            loading={false}
            anchor={{ left: 20, top: 40, bottom: 60 }}
            containerRef={containerRef}
            menuRef={menuRef}
            onActiveChange={() => {}}
            onSelect={() => {}}
          />
        </div>
      </LocaleProvider>,
    );
    expect(view.getByText("No matches.")).toBeDefined();
  });
});
