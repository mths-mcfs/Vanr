import { describe, expect, mock, test } from "bun:test";
import { fireEvent, render, within } from "@testing-library/react";
import { createRef } from "react";
import { LocaleProvider } from "../../../i18n/react.tsx";
import { memoryStore } from "../../../platform/storage.ts";
import { buildPreviewBreadcrumb, LinkPreview } from "./LinkPreview.tsx";
import type { PageSummaryCandidate } from "./MentionMenu.tsx";

const LEAF_PAGE: PageSummaryCandidate = {
  id: "pg_leaf",
  slug: "press-checklist",
  title: "Press checklist",
  folder: "Ops",
  altTitles: [],
  parentId: "pg_ops",
  icon: "📋",
  excerpt: "Check [[Ink suppliers|the ink]] before running the morning shift.",
};

const PAGES: PageSummaryCandidate[] = [
  { id: "pg_root", slug: "handbook", title: "Handbook", folder: "", altTitles: [], parentId: null },
  {
    id: "pg_ops",
    slug: "operations",
    title: "Operations",
    folder: "Ops",
    altTitles: [],
    parentId: "pg_root",
  },
  LEAF_PAGE,
];

describe("LinkPreview", () => {
  test("builds ancestor breadcrumb from parentId and falls back to folder", () => {
    expect(buildPreviewBreadcrumb(LEAF_PAGE, PAGES)).toBe("Handbook / Operations");
    expect(
      buildPreviewBreadcrumb(
        { slug: "loose", title: "Loose", folder: "Print/Guides", altTitles: [], parentId: null },
        PAGES,
      ),
    ).toBe("Print/Guides");
  });

  test("renders title, icon, breadcrumb and plain excerpt, and closes on Escape", () => {
    const onClose = mock(() => {});
    const containerRef = createRef<HTMLDivElement>();
    const view = render(
      <LocaleProvider initial="en" store={memoryStore()}>
        <div ref={containerRef}>
          <LinkPreview
            page={LEAF_PAGE}
            pages={PAGES}
            anchorRect={{ left: 100, right: 200, top: 80, bottom: 100 }}
            containerRef={containerRef}
            onClose={onClose}
          />
        </div>
      </LocaleProvider>,
    );

    const card = view.getByRole("tooltip", { name: "Page preview" });
    expect(within(card).getByText("Press checklist")).toBeDefined();
    expect(within(card).getByText("📋")).toBeDefined();
    expect(within(card).getByText("Handbook / Operations")).toBeDefined();
    expect(within(card).getByText("Check the ink before running the morning shift.")).toBeDefined();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test("shows fallback text when excerpt is empty and clamps position inside viewport", () => {
    const containerRef = createRef<HTMLDivElement>();
    const view = render(
      <LocaleProvider initial="en" store={memoryStore()}>
        <div ref={containerRef}>
          <LinkPreview
            page={{ slug: "empty", title: "Empty note", folder: "", altTitles: [], excerpt: "" }}
            pages={PAGES}
            anchorRect={{ left: 9999, right: 10050, top: 9999, bottom: 10020 }}
            containerRef={containerRef}
            onClose={() => {}}
          />
        </div>
      </LocaleProvider>,
    );

    const card = view.getByRole("tooltip", { name: "Page preview" });
    expect(within(card).getByText("No summary yet.")).toBeDefined();
    const left = Number.parseFloat(card.style.left);
    const top = Number.parseFloat(card.style.top);
    expect(left).toBeLessThanOrEqual(window.innerWidth);
    expect(top).toBeLessThanOrEqual(window.innerHeight);
  });
});
