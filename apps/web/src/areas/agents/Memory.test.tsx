import { describe, expect, test } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import { endpoints } from "@vanr/client";
import type { MemoryReview } from "@vanr/contract";
import { newServer, renderApp } from "../../../test/app.tsx";

const BASE = "/workspace/workspace_birchwood/agents/agt_scout";
const notes = (name: RegExp) =>
  within(screen.getByRole("list", { name }))
    .getAllByRole("listitem")
    .map((row) => row.querySelector(".memory-note__text")?.textContent);

describe("the agent's memory", () => {
  test("notes by group with their counts, the set-aside ones folded, and a search over subject and text", async () => {
    const app = await renderApp({ path: `${BASE}?view=memory`, signedInAs: "usr_iris" });
    expect(await screen.findByRole("list", { name: "On record (2)" })).toBeDefined();
    expect(screen.getByRole("list", { name: "Picked up (1)" })).toBeDefined();
    expect(screen.queryByRole("list", { name: /^Set aside/ }) === null).toBe(true);
    await app.user.click(screen.getByRole("button", { name: "Show 1 note set aside" }));
    expect(screen.getByRole("list", { name: "Set aside (1)" })).toBeDefined();
    expect(notes(/^On record/)).toEqual(["The shop orders paper on Mondays.", "Late orders go to Jonas."]);
    const paper = within(screen.getByRole("list", { name: /^On record/ })).getAllByRole("listitem")[0];
    expect(paper?.textContent).toContain("About paper");
    expect(paper?.textContent).toContain("3 uses");
    await app.user.type(screen.getByLabelText("Search the memory"), "JONAS");
    expect(notes(/^On record/)).toEqual(["Late orders go to Jonas."]);
    await app.user.clear(screen.getByLabelText("Search the memory"));
    await app.user.type(screen.getByLabelText("Search the memory"), "zebra");
    expect(screen.getByText("Nothing here matches “zebra”.")).toBeDefined();
  });

  test("a note's channel shows when the server names it, and nothing shows when it withholds it", async () => {
    const server = newServer();
    const late = server.agentAccess.memories.find((memory) => memory.text === "Late orders go to Jonas.");
    if (late?.origin) late.origin = { ...late.origin, channel: null };
    await renderApp({ path: `${BASE}?view=memory`, signedInAs: "usr_iris", server });
    const rows = within(await screen.findByRole("list", { name: /^On record/ })).getAllByRole("listitem");
    const paper = rows.find((row) => row.textContent?.includes("paper on Mondays"));
    const other = rows.find((row) => row.textContent?.includes("Late orders go to Jonas."));
    expect(paper?.querySelector(".memory-note__meta")?.textContent).toContain("#general");
    // No channel at all: the server names one with its #, and withheld means none shows.
    expect(other?.querySelector(".memory-note__meta")?.textContent?.includes("#")).toBe(false);
  });

  test("a member reads the notes and their history, without the controls", async () => {
    const app = await renderApp({ path: `${BASE}?view=memory`, signedInAs: "usr_iris" });
    await screen.findByRole("list", { name: /^On record/ });
    expect(screen.queryByRole("button", { name: "Edit" }) === null).toBe(true);
    await app.user.click(screen.getAllByRole("button", { name: "History" })[0] as HTMLElement);
    const dialog = await screen.findByRole("dialog", { name: "History of the note" });
    expect(within(dialog).getByText("Version 1")).toBeDefined();
  });

  test("the owner rewrites, pins, archives a note and undoes a person's edit", async () => {
    const app = await renderApp({ path: `${BASE}?view=memory`, signedInAs: "usr_ana" });
    const list = await screen.findByRole("list", { name: /^On record/ });
    const [paper, late] = within(list).getAllByRole("listitem");
    await app.user.click(within(paper as HTMLElement).getByRole("button", { name: "Edit" }));
    const form = screen.getByRole("form", { name: "Edit the note about paper" });
    await app.user.clear(within(form).getByLabelText("Text"));
    await app.user.type(within(form).getByLabelText("Text"), "Paper comes on Tuesdays.");
    await app.user.click(within(form).getByRole("button", { name: "Save note" }));
    expect(await screen.findByText("Note saved")).toBeDefined();
    await waitFor(() => expect(notes(/^On record/)).toContain("Paper comes on Tuesdays."));
    expect(app.server.agentAccess.memories.find((memory) => memory.id === "mem_paper")?.text).toBe(
      "Paper comes on Tuesdays.",
    );

    await app.user.click(within(late as HTMLElement).getByRole("button", { name: "Undo the person's edit" }));
    expect(await screen.findByText("The edit was undone")).toBeDefined();

    const first = within(screen.getByRole("list", { name: /^On record/ })).getAllByRole("listitem")[0];
    await app.user.click(within(first as HTMLElement).getByRole("button", { name: "Pin" }));
    await waitFor(() =>
      expect(app.server.agentAccess.memories.find((memory) => memory.id === "mem_paper")?.pinned).toBe(true),
    );
    const pinned = within(screen.getByRole("list", { name: /^On record/ })).getAllByRole("listitem")[0];
    await app.user.click(within(pinned as HTMLElement).getByRole("button", { name: "Archive" }));
    expect(await screen.findByText("Note archived")).toBeDefined();
    expect(await screen.findByRole("button", { name: "Show 2 notes set aside" })).toBeDefined();
  });

  test("editing starts from the note as it is now, not from a discarded draft", async () => {
    const app = await renderApp({ path: `${BASE}?view=memory`, signedInAs: "usr_ana" });
    const list = await screen.findByRole("list", { name: /^On record/ });
    const paper = within(list).getAllByRole("listitem")[0] as HTMLElement;
    await app.user.click(within(paper).getByRole("button", { name: "Edit" }));
    await app.user.type(screen.getByLabelText("Text"), " Draft to drop.");
    await app.user.click(screen.getByRole("button", { name: "Cancel" }));
    await app.user.click(within(paper).getByRole("button", { name: "Edit" }));
    expect((screen.getByLabelText("Text") as HTMLTextAreaElement).value).toBe(
      "The shop orders paper on Mondays.",
    );
  });

  test("a save on top of a change made meanwhile is refused, not written over it", async () => {
    const app = await renderApp({ path: `${BASE}?view=memory`, signedInAs: "usr_ana" });
    const list = await screen.findByRole("list", { name: /^On record/ });
    const paper = within(list).getAllByRole("listitem")[0] as HTMLElement;
    await app.user.click(within(paper).getByRole("button", { name: "Edit" }));
    // The agent rewrites the note while the person is editing it.
    const note = app.server.agentAccess.memories.find((memory) => memory.id === "mem_paper");
    if (note !== undefined)
      Object.assign(note, { text: "Paper now comes on Fridays.", sha256: "mem_paper-agent" });
    await app.user.type(screen.getByLabelText("Text"), " Mine.");
    await app.user.click(screen.getByRole("button", { name: "Save note" }));
    expect(await screen.findByText(/This note changed since you opened it/)).toBeDefined();
    expect(note?.text).toBe("Paper now comes on Fridays.");
  });

  test("the channel a note came from shows as the server names it", async () => {
    await renderApp({ path: `${BASE}?view=memory`, signedInAs: "usr_iris" });
    const list = await screen.findByRole("list", { name: /^On record/ });
    const paper = within(list).getAllByRole("listitem")[0];
    expect(paper?.textContent).toContain("#general");
    expect(paper?.textContent).not.toContain("##general");
  });

  test("another agent's memory page starts with an empty search", async () => {
    // Tally's page is already in the cache, so the switch shows no loading screen in between.
    const tally = "/workspace/workspace_birchwood/agents/agt_tally/memory";
    const app = await renderApp({ path: tally, signedInAs: "usr_iris" });
    await screen.findByRole("link", { name: "Back to Tally" });
    await screen.findByText("No memory files yet");
    await act(() => app.runtime.router.navigate({ to: `${BASE}/memory` }));
    await screen.findByRole("link", { name: "Back to Scout" });
    await app.user.type(screen.getByLabelText("Search the memory"), "paper");
    await act(() => app.runtime.router.navigate({ to: tally }));
    await screen.findByRole("link", { name: "Back to Tally" });
    expect((screen.getByLabelText("Search the memory") as HTMLInputElement).value).toBe("");
  });

  test("a memory that fails to load can be tried again", async () => {
    const server = newServer();
    server.force("listAgentMemories", { kind: "error", status: 503, code: "unavailable" }, 4);
    const app = await renderApp({ path: `${BASE}?view=memory`, signedInAs: "usr_iris", server });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The memory could not be loaded");
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("list", { name: /^On record/ })).toBeDefined();
  });

  test("the memory page: the notes, the memory files and the way back", async () => {
    const app = await renderApp({ path: `${BASE}/memory`, signedInAs: "usr_iris" });
    await screen.findByRole("region", { name: "Memory" });
    expect(document.title).toBe("Scout | Birchwood Labs | Vanr");
    const files = await screen.findByRole("list", { name: "Memory files" });
    expect(files.textContent).toContain("clients/acme.md");
    await app.user.click(screen.getByRole("link", { name: /Back to Scout/ }));
    await screen.findByRole("heading", { level: 1, name: "Scout" });
  });

  test("contradiction review queue renders Existing vs Proposed side by side and resolves via Keep existing, Supersede old, and Keep both", async () => {
    const server = newServer();
    const now = "2026-11-14T12:00:00.000Z";
    const pendingReviews: MemoryReview[] = [
      {
        id: "mrv_1",
        about: "paper",
        agentId: "agt_scout",
        conflictingMemoryId: "mem_paper",
        conflictingMemory: {
          id: "mem_paper",
          about: "paper",
          confidence: 1,
          kind: "fact",
          path: null,
          text: "The shop orders paper on Mondays.",
          updatedAt: now,
          validFrom: null,
          validUntil: null,
        },
        createdAt: now,
        decidedAt: null,
        deciderUserId: null,
        kind: "fact",
        memoryId: null,
        newPath: null,
        note: null,
        op: "create",
        origin: { at: now, by: null, channel: "#general", name: null },
        path: null,
        reason: "contradiction",
        reasons: ["contradiction"],
        resultMemoryId: null,
        runId: null,
        scope: "agent",
        status: "pending",
        text: "The shop orders paper on Fridays.",
        tool: "remember",
      },
      {
        id: "mrv_2",
        about: "hours",
        agentId: "agt_scout",
        conflictingMemoryId: "mem_hours",
        conflictingMemory: {
          id: "mem_hours",
          about: "hours",
          confidence: 1,
          kind: "fact",
          path: null,
          text: "Shop opens at 9am.",
          updatedAt: now,
          validFrom: null,
          validUntil: null,
        },
        createdAt: now,
        decidedAt: null,
        deciderUserId: null,
        kind: "fact",
        memoryId: null,
        newPath: null,
        note: null,
        op: "create",
        origin: { at: now, by: null, channel: "#general", name: null },
        path: null,
        reason: "contradiction",
        reasons: ["contradiction"],
        resultMemoryId: null,
        runId: null,
        scope: "agent",
        status: "pending",
        text: "Shop opens at 10am.",
        tool: "remember",
      },
      {
        id: "mrv_3",
        about: "shipping",
        agentId: "agt_scout",
        conflictingMemoryId: "mem_ship",
        conflictingMemory: {
          id: "mem_ship",
          about: "shipping",
          confidence: 1,
          kind: "decision",
          path: null,
          text: "Use carrier A for local orders.",
          updatedAt: now,
          validFrom: null,
          validUntil: null,
        },
        createdAt: now,
        decidedAt: null,
        deciderUserId: null,
        kind: "decision",
        memoryId: null,
        newPath: null,
        note: null,
        op: "create",
        origin: { at: now, by: null, channel: "#general", name: null },
        path: null,
        reason: "contradiction",
        reasons: ["contradiction"],
        resultMemoryId: null,
        runId: null,
        scope: "agent",
        status: "pending",
        text: "Use carrier B for urgent orders.",
        tool: "remember",
      },
    ];
    const decisions: { id: string; action: string; body: Record<string, unknown> }[] = [];
    const origFetch = server.fetch.bind(server);
    server.fetch = (jar) => {
      const base = origFetch(jar);
      return async (url, init) => {
        const parsed = new URL(url, "https://vanr.test");
        if (parsed.pathname.endsWith("/memory-reviews") && (init.method ?? "GET") === "GET") {
          return Response.json({ reviews: pendingReviews.filter((r) => r.status === "pending") });
        }
        const match = /\/memory-reviews\/([^/]+)\/(approve|reject)$/.exec(parsed.pathname);
        if (match && (init.method ?? "GET") === "POST") {
          const [, id = "", action = ""] = match;
          const body = typeof init.body === "string" && init.body ? JSON.parse(init.body) : {};
          decisions.push({ id, action, body });
          const target = pendingReviews.find((r) => r.id === id);
          if (target) target.status = action === "approve" ? "approved" : "rejected";
          return Response.json(target ?? {});
        }
        return base(url, init);
      };
    };

    const app = await renderApp({ path: `${BASE}?view=memory`, signedInAs: "usr_ana", server });
    const queue = await screen.findByRole("list", { name: "Pending reviews (3)" });
    const cards = within(queue).getAllByRole("listitem");
    expect(cards).toHaveLength(3);
    // Uses #193 decision Callout with Existing vs Proposed comparison.
    expect(cards[0]?.querySelector('[data-tone="decision"]') != null).toBe(true);
    expect(cards[0]?.textContent).toContain("Existing");
    expect(cards[0]?.textContent).toContain("The shop orders paper on Mondays.");
    expect(cards[0]?.textContent).toContain("Proposed");
    expect(cards[0]?.textContent).toContain("The shop orders paper on Fridays.");

    // 1. Supersede old on mrv_1
    await app.user.click(within(cards[0] as HTMLElement).getByRole("button", { name: "Supersede old" }));
    expect(await screen.findByText("Superseded the old memory")).toBeDefined();
    await waitFor(() => expect(screen.getByRole("list", { name: "Pending reviews (2)" })).toBeDefined());

    // 2. Keep existing on mrv_2
    const afterOne = within(screen.getByRole("list", { name: "Pending reviews (2)" })).getAllByRole(
      "listitem",
    );
    await app.user.click(within(afterOne[0] as HTMLElement).getByRole("button", { name: "Keep existing" }));
    expect(await screen.findByText("Kept the existing memory")).toBeDefined();
    await waitFor(() => expect(screen.getByRole("list", { name: "Pending reviews (1)" })).toBeDefined());

    // 3. Keep both on mrv_3
    const afterTwo = within(screen.getByRole("list", { name: "Pending reviews (1)" })).getAllByRole(
      "listitem",
    );
    await app.user.click(within(afterTwo[0] as HTMLElement).getByRole("button", { name: "Keep both" }));
    expect(await screen.findByText("Kept both memories")).toBeDefined();
    await waitFor(() => expect(screen.queryByRole("list", { name: /^Pending reviews/ }) === null).toBe(true));

    expect(decisions).toEqual([
      { id: "mrv_1", action: "approve", body: { resolution: "supersede" } },
      { id: "mrv_2", action: "reject", body: { note: "keep_existing" } },
      { id: "mrv_3", action: "approve", body: { resolution: "keep_both" } },
    ]);
  });

  test("rolling-upgrade wire decoders default missing bitemporal and contradiction fields cleanly", () => {
    const listMem = endpoints.listAgentMemories.reply;
    const listRev = endpoints.listMemoryReviews.reply;
    if (listMem.kind !== "json" || listRev.kind !== "json") throw new Error("expected json replies");
    const legacyMemory = {
      id: "mem_legacy",
      about: "paper",
      agentId: "agt_scout",
      archived: false,
      createdAt: "2026-11-01T00:00:00.000Z",
      editorUserId: null,
      kind: "fact",
      lastUsedAt: null,
      origin: null,
      path: null,
      pinned: false,
      replaces: null,
      scope: "agent",
      sha256: "abc",
      source: null,
      text: "Legacy fact",
      untrustedSource: false,
      updatedAt: "2026-11-01T00:00:00.000Z",
      uses: 0,
      verified: false,
    };
    const decodedMem = listMem.schema.check({ memories: [legacyMemory] }, "$");
    expect(decodedMem.ok).toBe(true);
    if (decodedMem.ok) {
      expect(decodedMem.value[0]).toMatchObject({
        validFrom: null,
        validUntil: null,
        supersededBy: null,
        confidence: 1,
      });
    }
    const legacyReview = {
      id: "mrv_legacy",
      about: null,
      agentId: "agt_scout",
      createdAt: "2026-11-01T00:00:00.000Z",
      decidedAt: null,
      deciderUserId: null,
      kind: "fact",
      memoryId: null,
      newPath: null,
      note: null,
      op: "create",
      origin: { at: "2026-11-01T00:00:00.000Z", by: null, channel: null, name: null },
      path: null,
      reasons: ["mail_read inbox/1"],
      resultMemoryId: null,
      runId: null,
      scope: "agent",
      status: "pending",
      text: "Legacy candidate",
      tool: "remember",
    };
    const decodedRev = listRev.schema.check({ reviews: [legacyReview] }, "$");
    expect(decodedRev.ok).toBe(true);
    if (decodedRev.ok) {
      expect(decodedRev.value[0]).toMatchObject({
        reason: "untrusted_source",
        conflictingMemoryId: null,
        conflictingMemory: null,
      });
    }
  });

  test("archive and rename review cards show the operation, destination path, and Current note label; superseded notes disable Restore", async () => {
    const server = newServer();
    const now = "2026-11-14T12:00:00.000Z";
    server.agentAccess.memories.push({
      id: "mem_superseded_old",
      about: "hours",
      agentId: "agt_scout",
      archived: true,
      confidence: 1,
      createdAt: now,
      editorUserId: null,
      kind: "fact",
      lastUsedAt: null,
      origin: null,
      path: null,
      pinned: false,
      replaces: null,
      scope: "agent",
      sha256: "sha_sup",
      source: "conversation",
      supersededBy: "mem_paper",
      text: "Shop used to open at 8am.",
      untrustedSource: false,
      updatedAt: now,
      uses: 0,
      validFrom: "2026-10-01T00:00:00.000Z",
      validUntil: now,
      verified: false,
    });
    const pendingReviews: MemoryReview[] = [
      {
        id: "mrv_arch",
        about: null,
        agentId: "agt_scout",
        conflictingMemory: null,
        conflictingMemoryId: null,
        createdAt: now,
        decidedAt: null,
        deciderUserId: null,
        kind: "fact",
        memoryId: "mem_paper",
        newPath: null,
        note: null,
        op: "archive",
        origin: { at: now, by: null, channel: "#general", name: null },
        path: "notes/old.md",
        reason: "untrusted_source",
        reasons: ["mail_read inbox/9"],
        resultMemoryId: null,
        runId: null,
        scope: "agent",
        status: "pending",
        text: "Old note content to archive.",
        tool: "memory",
      },
      {
        id: "mrv_ren",
        about: null,
        agentId: "agt_scout",
        conflictingMemory: null,
        conflictingMemoryId: null,
        createdAt: now,
        decidedAt: null,
        deciderUserId: null,
        kind: "fact",
        memoryId: "mem_paper",
        newPath: "clients/acme-2026.md",
        note: null,
        op: "rename",
        origin: { at: now, by: null, channel: "#general", name: null },
        path: "clients/acme.md",
        reason: "untrusted_source",
        reasons: ["web_fetch example.com"],
        resultMemoryId: null,
        runId: null,
        scope: "agent",
        status: "pending",
        text: "Acme account overview.",
        tool: "memory",
      },
    ];
    const origFetch = server.fetch.bind(server);
    server.fetch = (jar) => {
      const base = origFetch(jar);
      return async (url, init) => {
        const parsed = new URL(url, "https://vanr.test");
        if (parsed.pathname.endsWith("/memory-reviews") && (init.method ?? "GET") === "GET") {
          expect(parsed.searchParams.get("includeWorkspace")).toBe("true");
          return Response.json({ reviews: pendingReviews });
        }
        return base(url, init);
      };
    };

    const app = await renderApp({ path: `${BASE}?view=memory`, signedInAs: "usr_ana", server });
    const queue = await screen.findByRole("list", { name: "Pending reviews (2)" });
    const cards = within(queue).getAllByRole("listitem");
    expect(cards[0]?.textContent).toContain("Archive memory from outside content");
    expect(cards[0]?.textContent).toContain("Archive");
    expect(cards[0]?.textContent).toContain("Current note");
    expect(cards[0]?.textContent).not.toContain("Proposed");

    expect(cards[1]?.textContent).toContain("Rename memory from outside content");
    expect(cards[1]?.textContent).toContain("Rename to clients/acme-2026.md");
    expect(cards[1]?.textContent).toContain("Current note");
    expect(cards[1]?.textContent).not.toContain("Proposed");

    // Among the notes set aside, superseded notes disable Restore so the user never gets a misleading restore.
    await app.user.click(screen.getByRole("button", { name: /^Show .* set aside$/ }));
    const archivedList = await screen.findByRole("list", { name: /^Set aside/ });
    const supersededItem = within(archivedList)
      .getAllByRole("listitem")
      .find((item) => item.textContent?.includes("Shop used to open at 8am."));
    if (!supersededItem) throw new Error("expected superseded note");
    expect(supersededItem.textContent).toContain("Superseded");
    const restoreBtn = within(supersededItem).getByRole("button", { name: "Restore" }) as HTMLButtonElement;
    expect(restoreBtn.disabled).toBe(true);
  });

  test("future-scheduled notes render in the Scheduled section with no Restore button, and same-path conflicts disable Keep both", async () => {
    const server = newServer();
    const now = "2026-11-14T12:00:00.000Z";
    const futureIso = "2099-05-01T00:00:00.000Z";
    server.agentAccess.memories.push({
      id: "mem_future_sched",
      about: "launch",
      agentId: "agt_scout",
      archived: false,
      confidence: 1,
      createdAt: now,
      editorUserId: null,
      kind: "fact",
      lastUsedAt: null,
      origin: null,
      path: null,
      pinned: false,
      replaces: null,
      scope: "agent",
      sha256: "sha_future",
      source: "person",
      supersededBy: null,
      text: "Summer hours start next quarter.",
      untrustedSource: false,
      updatedAt: now,
      uses: 0,
      validFrom: futureIso,
      validUntil: null,
      verified: true,
    });
    const samePathReview: MemoryReview = {
      id: "mrv_same_path",
      about: null,
      agentId: "agt_scout",
      conflictingMemoryId: "mem_acme_file",
      conflictingMemory: {
        id: "mem_acme_file",
        about: null,
        confidence: 1,
        kind: "fact",
        path: "clients/acme.md",
        text: "Billing currency is USD.",
        updatedAt: now,
        validFrom: null,
        validUntil: null,
      },
      createdAt: now,
      decidedAt: null,
      deciderUserId: null,
      kind: "fact",
      memoryId: null,
      newPath: null,
      note: null,
      op: "create",
      origin: { at: now, by: null, channel: "#general", name: null },
      path: "clients/acme.md",
      reason: "contradiction",
      reasons: ["contradiction"],
      resultMemoryId: null,
      runId: null,
      scope: "agent",
      status: "pending",
      text: "Billing currency is EUR.",
      tool: "memory",
    };
    const origFetch = server.fetch.bind(server);
    server.fetch = (jar) => {
      const base = origFetch(jar);
      return async (url, init) => {
        const parsed = new URL(url, "https://vanr.test");
        if (parsed.pathname.endsWith("/memory-reviews") && (init.method ?? "GET") === "GET") {
          return Response.json({ reviews: [samePathReview] });
        }
        return base(url, init);
      };
    };

    await renderApp({ path: `${BASE}?view=memory`, signedInAs: "usr_ana", server });
    // Future-scheduled note is NOT counted in On record (still 2), Picked up (1), or Set aside (1).
    expect(await screen.findByRole("list", { name: "On record (2)" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Show 1 note set aside" })).toBeDefined();
    const scheduledList = screen.getByRole("list", { name: "Scheduled (1)" });
    expect(scheduledList.textContent).toContain("Summer hours start next quarter.");
    expect(scheduledList.textContent).toContain("Scheduled");
    expect(within(scheduledList).queryByRole("button", { name: "Restore" }) === null).toBe(true);
    expect(within(scheduledList).getByRole("button", { name: "Archive" })).toBeDefined();

    // Same-path contradiction disables Keep both while leaving Supersede old and Keep existing enabled.
    const queue = screen.getByRole("list", { name: "Pending reviews (1)" });
    const keepBothBtn = within(queue).getByRole("button", { name: "Keep both" }) as HTMLButtonElement;
    const supersedeBtn = within(queue).getByRole("button", { name: "Supersede old" }) as HTMLButtonElement;
    expect(keepBothBtn.disabled).toBe(true);
    expect(supersedeBtn.disabled).toBe(false);
  });
});
