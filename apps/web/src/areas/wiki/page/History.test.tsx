// Readable History diffs, bounded real-path rendering (150k lines, 700+ changed lines,
// 2200-char lines with server parts), Human vs Agent revision badges, and safe version
// restoration (double-click, same-tick 4409 lock, unmount invalidation, and stale-response guards).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { WikiDiff } from "@vanr/contract";
import { diffText } from "@vanr/engine/wiki/diff";
import { newServer, renderApp, TEST_NOW } from "../../../../test/app.tsx";
import { FakeCollabSocket } from "../../../../test/live-socket.ts";
import {
  computeSafeWordDiff,
  MAX_INLINE_HIGHLIGHTED_LINES,
  MAX_INLINE_LINE_CHARS,
  MAX_RENDERED_DIFF_LINES,
  MAX_TOTAL_INLINE_MARKS,
  prepareVisibleDiffRows,
} from "./History.tsx";

const WIKI = "/workspace/workspace_birchwood/wiki";
const PAGE = `${WIKI}/press-checklist`;
const live = FakeCollabSocket as unknown as new (url: string) => WebSocket;

beforeEach(() => {
  FakeCollabSocket.instances = [];
  FakeCollabSocket.nextScope = "read-write";
  FakeCollabSocket.failHandshake = false;
  FakeCollabSocket.autoOpen = true;
});

afterEach(() => {
  FakeCollabSocket.nextScope = "read-write";
});

describe("bounded real-path diff preparation", () => {
  test("handles 150,000 removed lines without stack overflow and slices before enriching", () => {
    const total = 150_000;
    const hugeRows: WikiDiff["lines"] = Array.from({ length: total }, () => ({
      kind: "del" as const,
      text: "x",
    }));

    const started = performance.now();
    const prepared = prepareVisibleDiffRows(hugeRows, MAX_RENDERED_DIFF_LINES);
    const elapsed = performance.now() - started;

    expect(prepared.rows).toHaveLength(MAX_RENDERED_DIFF_LINES);
    expect(prepared.remaining).toBe(total - MAX_RENDERED_DIFF_LINES);
    expect(elapsed).toBeLessThan(250);
  });

  test("degrades server-provided parts on 2,200-char dense lines and caps inline marks across 700+ lines", () => {
    const longText = "a ".repeat(1_100); // 2,200 chars > MAX_INLINE_LINE_CHARS (2,000)
    expect(longText.length).toBeGreaterThan(MAX_INLINE_LINE_CHARS);
    expect(computeSafeWordDiff(longText, `${longText}b`)).toBeNull();

    const serverParts = Array.from({ length: 880 }, (_, i) => ({
      kind: i % 2 === 0 ? ("same" as const) : ("add" as const),
      text: "x ",
    }));
    const preparedLong = prepareVisibleDiffRows([{ kind: "add", text: longText, parts: serverParts }]);
    expect(preparedLong.simplified).toBe(true);
    const row = preparedLong.rows[0];
    expect(row !== undefined && row.kind === "add" ? row.parts : "unexpected").toBeUndefined();

    // 700 server-provided highlighted lines cap inline highlights at MAX_INLINE_HIGHLIGHTED_LINES.
    const manyServerRows: WikiDiff["lines"] = Array.from({ length: 700 }, (_, i) => ({
      kind: i % 2 === 0 ? ("del" as const) : ("add" as const),
      text: `Line ${i} changed`,
      parts: [
        { kind: "same" as const, text: `Line ${i} ` },
        { kind: i % 2 === 0 ? ("del" as const) : ("add" as const), text: "changed" },
      ],
    }));
    const preparedMany = prepareVisibleDiffRows(manyServerRows, MAX_RENDERED_DIFF_LINES);
    expect(preparedMany.rows).toHaveLength(MAX_RENDERED_DIFF_LINES);
    expect(preparedMany.remaining).toBe(100);
    expect(preparedMany.simplified).toBe(true);
    const withParts = preparedMany.rows.filter((r) => r.kind !== "gap" && r.parts !== undefined).length;
    expect(withParts).toBe(MAX_INLINE_HIGHLIGHTED_LINES);
  });
});

describe("HistoryView readable diff, metadata and safe restore", () => {
  test("renders +/- prefixes, +N/-M counters, word highlights, and Human vs Agent metadata badges", async () => {
    const server = newServer();
    const page = server.wiki.pages.find((each) => each.slug === "press-checklist");
    if (page === undefined) throw new Error("missing press-checklist");
    page.versions[0] = {
      version: 1,
      title: "Press checklist",
      body: "Check oil level.\nClean the rollers.",
      author: { type: "person", id: "usr_ana" },
      at: "2026-11-12T10:00:00.000Z",
      note: "publish",
    };
    page.versions[1] = {
      version: 2,
      title: "Press checklist",
      body: "Check synthetic oil level.\nClean the rollers.",
      author: {
        type: "agent",
        id: "agt_scout",
        actingFor: "usr_ana",
      } as (typeof page.versions)[number]["author"],
      at: "2026-11-13T14:30:00.000Z",
      note: "proposal prp_1",
    };

    await renderApp({ path: `${PAGE}?about=history`, signedInAs: "usr_ana", server });
    const dialog = await screen.findByRole("dialog", { name: "History of Press checklist" });
    const versions = within(dialog).getByRole("list", { name: "Versions" });

    const v2Btn = within(versions).getByRole("button", { name: /Version 2/ });
    const v1Btn = within(versions).getByRole("button", { name: /Version 1/ });
    expect(within(v2Btn).getByText("Agent")).toBeDefined();
    expect(within(v2Btn).getByText("Scout for Ana Beatriz Souza")).toBeDefined();
    expect(within(v1Btn).getByText("Human")).toBeDefined();
    expect(within(v1Btn).getByText("Ana Beatriz Souza")).toBeDefined();

    expect(await within(dialog).findByText("+1")).toBeDefined();
    expect(within(dialog).getByText("-1")).toBeDefined();
    const lines = within(dialog).getByRole("list", { name: "Changed lines" });
    const delLine = lines.querySelector(".wiki-diff__line--del");
    const addLine = lines.querySelector(".wiki-diff__line--add");
    expect(delLine?.querySelector(".wiki-diff__sign")?.textContent).toBe("-");
    expect(addLine?.querySelector(".wiki-diff__sign")?.textContent).toBe("+");
    expect(addLine?.querySelector("mark.wiki-diff__word--add")?.textContent).toContain("synthetic");
  });

  test("S3/A4 & S5/A8: renders 150k removed lines and 700+ lines with 2,200-char server parts without overflowing or rendering dense marks", async () => {
    const server = newServer();
    const origFetch = server.fetch.bind(server);
    const longLine = "word ".repeat(440); // 2,200 chars
    const denseParts = Array.from({ length: 880 }, (_, i) => ({
      kind: i % 2 === 0 ? ("same" as const) : ("add" as const),
      text: "w ",
    }));
    const serverLines: WikiDiff["lines"] = [
      { kind: "add", text: longLine, parts: denseParts },
      ...Array.from({ length: 720 }, (_, i) => ({
        kind: i % 2 === 0 ? ("del" as const) : ("add" as const),
        text: `Changed line ${i}`,
        parts: [
          { kind: "same" as const, text: "Changed " },
          { kind: i % 2 === 0 ? ("del" as const) : ("add" as const), text: `line ${i}` },
        ],
      })),
    ];
    server.fetch = (jar) => {
      const inner = origFetch(jar);
      return async (url, init) => {
        if (String(url).includes("/wiki/pages/press-checklist/diff")) {
          const base = await (await inner(url, init)).json();
          return Response.json({
            ...base,
            lines: serverLines,
            stats: { added: 361, removed: 360 },
          });
        }
        return inner(url, init);
      };
    };

    const app = await renderApp({ path: `${PAGE}?about=history`, signedInAs: "usr_ana", server });
    const dialog = await screen.findByRole("dialog", { name: "History of Press checklist" });
    const lines = await within(dialog).findByRole("list", { name: "Changed lines" });
    expect(lines.querySelectorAll("li").length).toBe(MAX_RENDERED_DIFF_LINES);
    expect(within(dialog).getByText("Large comparison: simplified line view.")).toBeDefined();
    // First row (2,200 chars with 880 parts) degraded to plain text with 0 <mark> elements.
    expect(lines.querySelector("li")?.querySelectorAll("mark").length).toBe(0);
    // Total inline highlighted lines stay capped at MAX_INLINE_HIGHLIGHTED_LINES.
    expect(lines.querySelectorAll("mark").length).toBeLessThanOrEqual(MAX_INLINE_HIGHLIGHTED_LINES);

    await app.user.click(within(dialog).getByRole("button", { name: /Show 121 remaining lines/ }));
    expect(lines.querySelectorAll("li").length).toBe(serverLines.length);
  });

  test("S5/A8: enforces global MAX_TOTAL_INLINE_MARKS across 700 dense lines from diffText", async () => {
    const before = Array.from({ length: 700 }, (_, i) => `${"aa b ".repeat(63)}${i}`).join("\n");
    const after = Array.from({ length: 700 }, (_, i) => `${"aa c ".repeat(63)}${i}`).join("\n");
    const computed = diffText(before, after);

    // Direct check on prepareVisibleDiffRows: total inline marks never exceed MAX_TOTAL_INLINE_MARKS.
    const prepared = prepareVisibleDiffRows(computed.rows, MAX_RENDERED_DIFF_LINES);
    const preparedMarks = prepared.rows.reduce((sum, row) => {
      if (row.kind === "gap" || row.parts === undefined) return sum;
      return sum + row.parts.filter((part) => part.kind !== "same").length;
    }, 0);
    expect(prepared.rows).toHaveLength(MAX_RENDERED_DIFF_LINES);
    expect(prepared.simplified).toBe(true);
    expect(preparedMarks).toBeGreaterThan(0);
    expect(preparedMarks).toBeLessThanOrEqual(MAX_TOTAL_INLINE_MARKS);

    // End-to-end HistoryView check: rendered DOM stays bounded at <= MAX_TOTAL_INLINE_MARKS (not 25,200).
    const server = newServer();
    const origFetch = server.fetch.bind(server);
    server.fetch = (jar) => {
      const inner = origFetch(jar);
      return async (url, init) => {
        if (String(url).includes("/wiki/pages/press-checklist/diff")) {
          const base = await (await inner(url, init)).json();
          return Response.json({
            ...base,
            lines: computed.rows,
            stats: { added: computed.added, removed: computed.removed },
          });
        }
        return inner(url, init);
      };
    };

    const app = await renderApp({ path: `${PAGE}?about=history`, signedInAs: "usr_ana", server });
    const dialog = await screen.findByRole("dialog", { name: "History of Press checklist" });
    const lines = await within(dialog).findByRole("list", { name: "Changed lines" });
    expect(lines.querySelectorAll("li").length).toBe(MAX_RENDERED_DIFF_LINES);
    const renderedMarks = lines.querySelectorAll("mark").length;
    expect(renderedMarks).toBeGreaterThan(0);
    expect(renderedMarks).toBeLessThanOrEqual(MAX_TOTAL_INLINE_MARKS);
    expect(within(dialog).getByText("Large comparison: simplified line view.")).toBeDefined();
    app.unmount();
  });

  test("guards restore against synchronous double clicks", async () => {
    const server = newServer();
    const held = server.hold("restoreWikiPageVersion");
    const app = await renderApp({ path: `${PAGE}?about=history`, signedInAs: "usr_ana", server });
    const dialog = await screen.findByRole("dialog", { name: "History of Press checklist" });

    await app.user.click(within(dialog).getByRole("button", { name: /Version 1/ }));
    const restoreBtn = await within(dialog).findByRole("button", { name: "Restore version 1" });
    fireEvent.click(restoreBtn);
    fireEvent.click(restoreBtn);
    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "restoreWikiPageVersion")).toHaveLength(1),
    );

    held.release();
    expect(await screen.findByText("Version 1 is back as version 3.")).toBeDefined();
    expect(server.calls.filter((call) => call.method === "restoreWikiPageVersion")).toHaveLength(1);
  });

  test("A5: blocks restore on read-only pages and synchronously on same-tick 4409 lock + click", async () => {
    const roServer = newServer();
    const holidays = roServer.wiki.pages.find((each) => each.slug === "holidays");
    if (holidays !== undefined) {
      holidays.versions.push({
        version: 2,
        title: "Holidays",
        body: "Updated dates.",
        author: { type: "person", id: "usr_ana" },
        at: TEST_NOW.toISOString(),
        note: null,
      });
    }
    const roApp = await renderApp({
      path: `${WIKI}/holidays?about=history`,
      signedInAs: "usr_iris",
      server: roServer,
    });
    const roDialog = await screen.findByRole("dialog", { name: "History of Holidays" });
    await roApp.user.click(within(roDialog).getByRole("button", { name: /Version 1/ }));
    expect(within(roDialog).queryByRole("button", { name: "Restore version 1" })).toBeNull();
    expect(within(roDialog).getByText("Read-only: restoring versions is disabled.")).toBeDefined();
    roApp.unmount();

    // Same-tick 4409 close + click on Restore must send zero restore requests.
    const liveServer = newServer();
    const app = await renderApp({
      path: `${PAGE}?about=history`,
      signedInAs: "usr_iris",
      server: liveServer,
      wikiSocket: live,
    });
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Published (v2)"));
    const dialog = await screen.findByRole("dialog", { name: "History of Press checklist" });
    await app.user.click(within(dialog).getByRole("button", { name: /Version 1/ }));
    const restoreBtn = within(dialog).getByRole("button", { name: "Restore version 1" });

    const page = liveServer.wiki.pages.find((each) => each.slug === "press-checklist");
    if (page !== undefined) page.locked = true;
    FakeCollabSocket.nextScope = "readonly";
    await act(async () => {
      FakeCollabSocket.instances[0]?.serverClose(4409, "reconnect-read-only");
      fireEvent.click(restoreBtn);
    });

    expect(liveServer.calls.filter((call) => call.method === "restoreWikiPageVersion")).toHaveLength(0);
    await waitFor(() =>
      expect(within(dialog).queryByRole("button", { name: "Restore version 1" }) === null).toBe(true),
    );
    expect(within(dialog).getByText("Read-only: restoring versions is disabled.")).toBeDefined();
  });

  test("S4/A1: closing History with Escape during an in-flight restore still invalidates and refreshes the page", async () => {
    const server = newServer();
    const app = await renderApp({ path: `${PAGE}?about=history`, signedInAs: "usr_ana", server });
    const dialog = await screen.findByRole("dialog", { name: "History of Press checklist" });

    await app.user.click(within(dialog).getByRole("button", { name: /Version 1/ }));
    const heldRestore = server.hold("restoreWikiPageVersion");
    await app.user.click(within(dialog).getByRole("button", { name: "Restore version 1" }));
    const getCallsBefore = server.calls.filter((call) => call.method === "getWikiPage").length;

    // Close History (unmounts HistoryView) while restore is still in flight.
    await app.user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "History of Press checklist" }) === null).toBe(true),
    );

    await act(async () => heldRestore.release());
    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "getWikiPage").length).toBeGreaterThan(
        getCallsBefore,
      ),
    );
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Text of Press checklist" }).textContent).not.toContain(
        "Cover the press",
      ),
    );
  });

  test("A6: switching to v2 while v1 restore is in flight keeps History open on v2 while refreshing the page", async () => {
    const server = newServer();
    const app = await renderApp({ path: `${PAGE}?about=history`, signedInAs: "usr_ana", server });
    const dialog = await screen.findByRole("dialog", { name: "History of Press checklist" });

    await app.user.click(within(dialog).getByRole("button", { name: /Version 1/ }));
    const heldRestore = server.hold("restoreWikiPageVersion");
    await app.user.click(within(dialog).getByRole("button", { name: "Restore version 1" }));
    await app.user.click(within(dialog).getByRole("button", { name: /Version 2/ }));

    await act(async () => heldRestore.release());
    expect(await screen.findByText("Version 1 is back as version 3.")).toBeDefined();
    // History stays open on the v2 comparison instead of closing out from under the user.
    expect(screen.getByRole("dialog", { name: "History of Press checklist" })).toBeDefined();
    expect(
      within(dialog)
        .getByRole("button", { name: /Version 2/ })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    await waitFor(() => expect(within(dialog).getByRole("button", { name: /Version 3/ })).toBeDefined());
  });

  test("A6: opening via Official: v1 (?about=history&version=1) does not reset v2 comparison when v3 arrives", async () => {
    const server = newServer();
    const page = server.wiki.pages.find((each) => each.slug === "press-checklist");
    if (page === undefined) throw new Error("missing press-checklist");
    page.docStatus = "draft";
    page.officialVersion = 1;

    const app = await renderApp({
      path: `${PAGE}?about=history&version=1`,
      signedInAs: "usr_ana",
      server,
    });
    const dialog = await screen.findByRole("dialog", { name: "History of Press checklist" });
    // Initially opens on v1 full text (via initialVersion=1).
    expect(await within(dialog).findByText("Version 1, full text:")).toBeDefined();
    expect(
      within(dialog)
        .getByRole("button", { name: /Version 1/ })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(within(dialog).getByRole("radio", { name: "Full text" }).getAttribute("aria-checked")).toBe(
      "true",
    );

    // Hold restore of v1, then manually switch to v2 and "The version before".
    const heldRestore = server.hold("restoreWikiPageVersion");
    await app.user.click(within(dialog).getByRole("button", { name: "Restore version 1" }));
    await app.user.click(within(dialog).getByRole("button", { name: /Version 2/ }));
    await app.user.click(within(dialog).getByRole("radio", { name: "The version before" }));
    expect(await within(dialog).findByText(/Version 1 → 2/)).toBeDefined();

    // Release restore: v3 arrives and page.history changes, but v2 diff must stay intact.
    await act(async () => heldRestore.release());
    expect(await screen.findByText("Version 1 is back as version 3.")).toBeDefined();
    await waitFor(() => expect(within(dialog).getByRole("button", { name: /Version 3/ })).toBeDefined());
    expect(
      within(dialog)
        .getByRole("button", { name: /Version 2/ })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      within(dialog).getByRole("radio", { name: "The version before" }).getAttribute("aria-checked"),
    ).toBe("true");
    expect(within(dialog).getByText(/Version 1 → 2/)).toBeDefined();
    expect(within(dialog).queryByText("Version 1, full text:") === null).toBe(true);
    app.unmount();
  });

  test("ignores stale diff and restore responses after switching revision or page", async () => {
    const server = newServer();
    const heldDiff = server.hold("getWikiPageDiff");
    const app = await renderApp({ path: `${PAGE}?about=history`, signedInAs: "usr_ana", server });
    const dialog = await screen.findByRole("dialog", { name: "History of Press checklist" });

    await app.user.click(within(dialog).getByRole("button", { name: /Version 1/ }));
    expect(await within(dialog).findByText("The first version, as it was written:")).toBeDefined();
    await act(async () => heldDiff.release());
    expect(within(dialog).getByText("The first version, as it was written:")).toBeDefined();
    expect(within(dialog).queryByText(/Version 1 → 2/)).toBeNull();

    server.force("restoreWikiPageVersion", { kind: "error", status: 500, code: "internal" }, 1);
    const heldFail = server.hold("restoreWikiPageVersion");
    await app.user.click(within(dialog).getByRole("button", { name: "Restore version 1" }));
    await app.user.click(within(dialog).getByRole("button", { name: /Version 2/ }));
    await act(async () => heldFail.release());
    await waitFor(() => expect(within(dialog).getByText(/Version 1 → 2/)).toBeDefined());
    expect(within(dialog).queryByText("The version could not be restored")).toBeNull();

    await app.user.click(within(dialog).getByRole("button", { name: /Version 1/ }));
    const heldRestore = server.hold("restoreWikiPageVersion");
    await app.user.click(within(dialog).getByRole("button", { name: "Restore version 1" }));
    await act(async () => {
      await app.runtime.router.navigate({ to: `${WIKI}/ink-suppliers` });
    });
    await screen.findByRole("heading", { level: 1, name: "Ink suppliers" });
    await act(async () => heldRestore.release());
    expect(screen.queryByText(/Version 1 is back/)).toBeNull();
  });
});
