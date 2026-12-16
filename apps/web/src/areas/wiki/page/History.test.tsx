// Readable History diffs, bounded DP linear fallback, Human vs Agent revision badges,
// and safe version restoration (double-click, read-only / 4409 lock, and stale-response guards).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { newServer, renderApp, TEST_NOW } from "../../../../test/app.tsx";
import { FakeCollabSocket } from "../../../../test/live-socket.ts";
import {
  computeSafeLineDiff,
  computeSafeWordDiff,
  MAX_DIFF_CELLS,
  MAX_RENDERED_DIFF_LINES,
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

describe("bounded safe diff algorithm", () => {
  test("computes exact LCS line diff with inline word marks and folded unchanged gaps", () => {
    const before = [
      "Line 1",
      "Line 2",
      "Line 3",
      "Line 4",
      "Line 5",
      "Old sentence here.",
      "Line 7",
      "Line 8",
      "Line 9",
      "Line 10",
      "Line 11",
    ].join("\n");
    const after = [
      "Line 1",
      "Line 2",
      "Line 3",
      "Line 4",
      "Line 5",
      "New sentence here.",
      "Line 7",
      "Line 8",
      "Line 9",
      "Line 10",
      "Line 11",
    ].join("\n");

    const result = computeSafeLineDiff(before, after, { context: 1 });
    expect(result.simplified).toBe(false);
    expect(result.stats).toEqual({ added: 1, removed: 1 });
    expect(result.lines[0]).toEqual({ kind: "gap", count: 4 });
    expect(result.lines.at(-1)).toEqual({ kind: "gap", count: 4 });

    const del = result.lines.find((row) => row.kind === "del");
    const add = result.lines.find((row) => row.kind === "add");
    expect(del && del.kind === "del" ? del.parts : undefined).toEqual([
      { kind: "del", text: "Old" },
      { kind: "same", text: " sentence here." },
    ]);
    expect(add && add.kind === "add" ? add.parts : undefined).toEqual([
      { kind: "add", text: "New" },
      { kind: "same", text: " sentence here." },
    ]);
  });

  test("falls back linearly on huge documents above MAX_DIFF_CELLS without freezing", () => {
    const size = 1_200; // 1200 x 1200 = 1,440,000 > MAX_DIFF_CELLS (250,000)
    expect(size * size).toBeGreaterThan(MAX_DIFF_CELLS);
    const before = Array.from({ length: size }, (_, i) => `Before line ${i}`).join("\n");
    const after = Array.from({ length: size }, (_, i) =>
      i % 2 === 0 ? `Before line ${i}` : `After line ${i}`,
    ).join("\n");

    const started = performance.now();
    const result = computeSafeLineDiff(before, after);
    const elapsed = performance.now() - started;

    expect(result.simplified).toBe(true);
    expect(result.stats.added).toBe(size / 2);
    expect(result.stats.removed).toBe(size / 2);
    expect(elapsed).toBeLessThan(500);
  });

  test("skips word-level diff safely on oversized single lines", () => {
    const huge = "word ".repeat(600); // > 2000 chars
    expect(computeSafeWordDiff(huge, `${huge}extra`)).toBeNull();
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

    // Human vs Agent badges in the version list.
    const v2Btn = within(versions).getByRole("button", { name: /Version 2/ });
    const v1Btn = within(versions).getByRole("button", { name: /Version 1/ });
    expect(within(v2Btn).getByText("Agent")).toBeDefined();
    expect(within(v2Btn).getByText("Scout for Ana Beatriz Souza")).toBeDefined();
    expect(within(v1Btn).getByText("Human")).toBeDefined();
    expect(within(v1Btn).getByText("Ana Beatriz Souza")).toBeDefined();

    // Accessible +/- prefixes, +1 / -1 counters, and inline word marks.
    expect(await within(dialog).findByText("+1")).toBeDefined();
    expect(within(dialog).getByText("-1")).toBeDefined();
    const lines = within(dialog).getByRole("list", { name: "Changed lines" });
    const delLine = lines.querySelector(".wiki-diff__line--del");
    const addLine = lines.querySelector(".wiki-diff__line--add");
    expect(delLine?.querySelector(".wiki-diff__sign")?.textContent).toBe("-");
    expect(addLine?.querySelector(".wiki-diff__sign")?.textContent).toBe("+");
    expect(addLine?.querySelector("mark.wiki-diff__word--add")?.textContent).toContain("synthetic");
  });

  test("caps huge diff rendering at MAX_RENDERED_DIFF_LINES and expands on demand", async () => {
    const server = newServer();
    const page = server.wiki.pages.find((each) => each.slug === "press-checklist");
    if (page === undefined) throw new Error("missing press-checklist");
    const total = MAX_RENDERED_DIFF_LINES + 25;
    page.versions[0] = {
      version: 1,
      title: "Press checklist",
      body: "Initial line",
      author: { type: "person", id: "usr_ana" },
      at: "2026-11-12T10:00:00.000Z",
      note: null,
    };
    page.versions[1] = {
      version: 2,
      title: "Press checklist",
      body: Array.from({ length: total }, (_, i) => `Added line ${i}`).join("\n"),
      author: { type: "person", id: "usr_ana" },
      at: "2026-11-13T10:00:00.000Z",
      note: null,
    };

    const app = await renderApp({ path: `${PAGE}?about=history`, signedInAs: "usr_ana", server });
    const dialog = await screen.findByRole("dialog", { name: "History of Press checklist" });
    const lines = await within(dialog).findByRole("list", { name: "Changed lines" });
    expect(lines.querySelectorAll("li").length).toBe(MAX_RENDERED_DIFF_LINES);

    const showMore = within(dialog).getByRole("button", { name: /Show 26 remaining lines/ });
    await app.user.click(showMore);
    expect(lines.querySelectorAll("li").length).toBe(total + 1);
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

  test("blocks restore on read-only pages and immediately when a 4409 lock arrives live", async () => {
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

    // Live 4409 lock while History is open removes Restore immediately.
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
    expect(within(dialog).getByRole("button", { name: "Restore version 1" })).toBeDefined();

    const page = liveServer.wiki.pages.find((each) => each.slug === "press-checklist");
    if (page !== undefined) page.locked = true;
    FakeCollabSocket.nextScope = "readonly";
    await act(async () => FakeCollabSocket.instances[0]?.serverClose(4409, "reconnect-read-only"));

    await waitFor(() =>
      expect(within(dialog).queryByRole("button", { name: "Restore version 1" })).toBeNull(),
    );
    expect(within(dialog).getByText("Read-only: restoring versions is disabled.")).toBeDefined();
  });

  test("ignores stale diff and restore responses after switching revision or page", async () => {
    const server = newServer();
    const heldDiff = server.hold("getWikiPageDiff");
    const app = await renderApp({ path: `${PAGE}?about=history`, signedInAs: "usr_ana", server });
    const dialog = await screen.findByRole("dialog", { name: "History of Press checklist" });

    // Switch to Version 1 while Version 2's diff is still in flight, then release Version 2's diff.
    await app.user.click(within(dialog).getByRole("button", { name: /Version 1/ }));
    expect(await within(dialog).findByText("The first version, as it was written:")).toBeDefined();
    await act(async () => heldDiff.release());
    expect(within(dialog).getByText("The first version, as it was written:")).toBeDefined();
    expect(within(dialog).queryByText(/Version 1 → 2/)).toBeNull();

    // Start a failing restore on Version 1, then switch to Version 2 before it rejects: no stale error on v2.
    server.force("restoreWikiPageVersion", { kind: "error", status: 500, code: "internal" }, 1);
    const heldFail = server.hold("restoreWikiPageVersion");
    await app.user.click(within(dialog).getByRole("button", { name: "Restore version 1" }));
    await app.user.click(within(dialog).getByRole("button", { name: /Version 2/ }));
    await act(async () => heldFail.release());
    await waitFor(() => expect(within(dialog).getByText(/Version 1 → 2/)).toBeDefined());
    expect(within(dialog).queryByText("The version could not be restored")).toBeNull();

    // Start a restore on Version 1, then navigate to another page before it resolves: no stale toast.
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
