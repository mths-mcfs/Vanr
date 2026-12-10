// Interactive tests for PR-3A:
// 1. Composer structured context chips (#channel, [[wiki page]]) with keyboard navigation, removal,
//    loading/empty fallbacks, and clean body serialization preserving @mentions.
// 2. Inline Generative UI approval cards (Approve/Reject -> API call & settled state, deduped against
//    message cards) and structured tool-output cards (query_base, code_run, search) in LiveRuns & Steps.
// 3. Realtime `message.posted` updating the rendered channel with zero redundant list refetches.
import { describe, expect, test } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import type { Message } from "@vanr/contract";
import { parseMentions } from "@vanr/engine/text";
import { parseWikiLinks, resolveTarget } from "@vanr/engine/wiki/links";
import { newServer, renderApp, TEST_NOW } from "../../../test/app.tsx";
import {
  type ContextChip,
  channelChoices,
  pickerTriggerAt,
  serializeBodyWithChips,
  wikiChoices,
} from "./Composer.tsx";

const WS = "workspace_birchwood";
const at = (minutes: number) => new Date(TEST_NOW.getTime() + minutes * 60_000).toISOString();

function message(fields: Partial<Message> & Pick<Message, "id" | "body">): Message {
  return {
    actions: [],
    agentMentionIds: [],
    author: { type: "person", id: "usr_jonas" },
    channelId: "ch_general",
    clientId: null,
    createdAt: at(-5),
    editedAt: null,
    memories: [],
    meta: {},
    reactions: [],
    receipts: { claimedBy: [], handled: [], viewedBy: [] },
    replyCount: 0,
    runId: null,
    threadId: null,
    usage: null,
    ...fields,
  };
}

const open = (path: string, signedInAs = "usr_ana", server = newServer()) =>
  renderApp({ path: `/workspace/${WS}${path}`, server, signedInAs });

describe("Composer structured context helpers", () => {
  test("detects [[wiki, #channel, and @mention triggers and ignores mid-word #", () => {
    expect(pickerTriggerAt("Check #des", 10)).toEqual({ kind: "channel", from: 6, query: "des" });
    expect(pickerTriggerAt("Read [[Press ch", 15)).toEqual({ kind: "wiki", from: 5, query: "Press ch" });
    expect(pickerTriggerAt("Ask @sco", 8)).toEqual({ kind: "mention", from: 4, query: "sco" });
    expect(pickerTriggerAt("https://vanr.test#section", 25)).toBeNull();
    expect(pickerTriggerAt("[[Press checklist]] done", 24)).toBeNull();
  });

  test("serializes chips cleanly without duplicating references already typed in the body", () => {
    const chips: ContextChip[] = [
      { kind: "channel", id: "ch_design", name: "design" },
      { kind: "wiki", slug: "press-checklist", title: "Press checklist" },
    ];
    expect(serializeBodyWithChips("Review @scout please", chips)).toBe(
      "Review @scout please\n\n#design [[Press checklist]]",
    );
    expect(serializeBodyWithChips("Already in #design", chips)).toBe(
      "Already in #design\n\n[[Press checklist]]",
    );
    expect(serializeBodyWithChips("", chips)).toBe("#design [[Press checklist]]");
  });

  test("disambiguates shared-title wiki chips across folders using server-accepted [[slug|Title]] links", () => {
    const pages = [
      { slug: "ops-checklist", title: "Checklist", folder: "Ops" },
      { slug: "eng-checklist", title: "Checklist", folder: "Eng" },
      { slug: "press-checklist", title: "Press checklist", folder: "Print" },
    ];
    const sharedChips: ContextChip[] = [
      { kind: "wiki", slug: "ops-checklist", title: "Checklist", folder: "Ops" },
      { kind: "wiki", slug: "eng-checklist", title: "Checklist", folder: "Eng" },
      { kind: "wiki", slug: "press-checklist", title: "Press checklist", folder: "Print" },
    ];
    const serialized = serializeBodyWithChips("Compare", sharedChips);
    expect(serialized).toBe(
      "Compare\n\n[[ops-checklist|Checklist]] [[eng-checklist|Checklist]] [[Press checklist]]",
    );
    const resolvedSlugs = parseWikiLinks(serialized).map((link) => resolveTarget(link.target, pages)?.slug);
    expect(resolvedSlugs).toEqual(["ops-checklist", "eng-checklist", "press-checklist"]);

    // A single disambiguated chip still emits [[slug|Title]] even if ambiguous [[Checklist]] is typed.
    const singleDisambiguated: ContextChip[] = [
      { kind: "wiki", slug: "eng-checklist", title: "Checklist", folder: "Eng", disambiguate: true },
    ];
    expect(serializeBodyWithChips("See [[Checklist]]", singleDisambiguated)).toBe(
      "See [[Checklist]]\n\n[[eng-checklist|Checklist]]",
    );
    // An unambiguous [[Eng/Checklist]] or [[eng-checklist|Checklist]] in the body is not duplicated.
    expect(serializeBodyWithChips("See [[Eng/Checklist]]", singleDisambiguated)).toBe(
      "See [[Eng/Checklist]]",
    );
    expect(serializeBodyWithChips("See [[eng-checklist|Checklist]]", singleDisambiguated)).toBe(
      "See [[eng-checklist|Checklist]]",
    );
  });

  test("serializes titles containing wiki link delimiters by slug so every valid title round-trips", () => {
    const pages = [
      { slug: "roadmap", title: "Roadmap", folder: "" },
      { slug: "roadmap-1", title: "Roadmap #1", folder: "" },
      { slug: "q1-q2", title: "Q1 | Q2", folder: "" },
      { slug: "spec-v2", title: "Spec [v2]", folder: "" },
    ];
    const chips: ContextChip[] = [
      { kind: "wiki", slug: "roadmap-1", title: "Roadmap #1" },
      { kind: "wiki", slug: "q1-q2", title: "Q1 | Q2" },
      { kind: "wiki", slug: "spec-v2", title: "Spec [v2]" },
    ];
    const serialized = serializeBodyWithChips("Review", chips);
    expect(serialized).toBe("Review\n\n[[roadmap-1|Roadmap #1]] [[q1-q2]] [[spec-v2]]");

    const parsed = parseWikiLinks(serialized);
    expect(parsed.map((link) => resolveTarget(link.target, pages)?.slug)).toEqual([
      "roadmap-1",
      "q1-q2",
      "spec-v2",
    ]);
    expect(parsed[0]?.anchor).toBeNull();
    expect(parsed[0]?.linkText).toBe("Roadmap #1");

    // Typing `[[Roadmap #1]]` targets `Roadmap` (not `roadmap-1`), so the chip must still serialize.
    expect(
      serializeBodyWithChips("Check [[Roadmap #1]]", [
        { kind: "wiki", slug: "roadmap-1", title: "Roadmap #1" },
      ]),
    ).toBe("Check [[Roadmap #1]]\n\n[[roadmap-1|Roadmap #1]]");
  });

  test("serializes wiki chips whose titles contain @mentions as bare [[slug]] so no unintended mention is introduced", () => {
    const pages = [
      { slug: "release-notes-scout", title: "Release notes @scout", folder: "" },
      { slug: "ops-release-notes", title: "Release notes @scout", folder: "Ops" },
      { slug: "contact", title: "Email a@b.com", folder: "" },
    ];
    const single = serializeBodyWithChips("Please review", [
      { kind: "wiki", slug: "release-notes-scout", title: "Release notes @scout" },
    ]);
    expect(single).toBe("Please review\n\n[[release-notes-scout]]");
    expect(parseMentions(single)).toEqual([]);
    expect(parseWikiLinks(single).map((link) => resolveTarget(link.target, pages)?.slug)).toEqual([
      "release-notes-scout",
    ]);

    const disambiguated = serializeBodyWithChips("Compare", [
      { kind: "wiki", slug: "release-notes-scout", title: "Release notes @scout", disambiguate: true },
      {
        kind: "wiki",
        slug: "ops-release-notes",
        title: "Release notes @scout",
        folder: "Ops",
        disambiguate: true,
      },
      { kind: "wiki", slug: "contact", title: "Email a@b.com" },
    ]);
    expect(disambiguated).toBe("Compare\n\n[[release-notes-scout]] [[ops-release-notes]] [[Email a@b.com]]");
    expect(parseMentions(disambiguated)).toEqual([]);
  });

  test("does not let code spans or escaped wiki link literals suppress attached wiki chips", () => {
    const chip: ContextChip[] = [{ kind: "wiki", slug: "press-checklist", title: "Press checklist" }];
    expect(serializeBodyWithChips("Mention `[[Press checklist]]` in code", chip)).toBe(
      "Mention `[[Press checklist]]` in code\n\n[[Press checklist]]",
    );
    expect(serializeBodyWithChips("Escaped \\[[Press checklist]] literal", chip)).toBe(
      "Escaped \\[[Press checklist]] literal\n\n[[Press checklist]]",
    );
    expect(serializeBodyWithChips("Fenced:\n```\n[[press-checklist]]\n```", chip)).toBe(
      "Fenced:\n```\n[[press-checklist]]\n```\n\n[[Press checklist]]",
    );
    // An actual active link still deduplicates cleanly.
    expect(serializeBodyWithChips("See [[Press checklist]]", chip)).toBe("See [[Press checklist]]");
  });

  test("ranks prefix channel and wiki matches first", () => {
    const channels = [
      {
        id: "ch_1",
        name: "print-design",
        topic: "",
        visibility: "public" as const,
        isGeneral: false,
        isMember: true,
        unreadCount: 0,
        budgetPerMonthUsd: null,
        createdAt: at(-10),
      },
      {
        id: "ch_2",
        name: "design",
        topic: "",
        visibility: "public" as const,
        isGeneral: false,
        isMember: true,
        unreadCount: 0,
        budgetPerMonthUsd: null,
        createdAt: at(-10),
      },
    ];
    expect(channelChoices(channels, "des").map((c) => c.name)).toEqual(["design", "print-design"]);

    const pages = [
      {
        slug: "daily-press",
        title: "Daily press",
        folder: "",
        tags: [],
        altTitles: [],
        excerpt: "",
        locked: false,
        pinned: false,
        props: {},
        restricted: false,
        sourceType: null,
        agentEdits: "direct" as const,
        updatedAt: at(-10),
        updatedBy: { type: "person" as const, id: "usr_ana" },
        version: 1,
      },
      {
        slug: "press-checklist",
        title: "Press checklist",
        folder: "Print",
        tags: [],
        altTitles: [],
        excerpt: "",
        locked: false,
        pinned: false,
        props: {},
        restricted: false,
        sourceType: null,
        agentEdits: "direct" as const,
        updatedAt: at(-10),
        updatedBy: { type: "person" as const, id: "usr_ana" },
        version: 1,
      },
    ];
    expect(wikiChoices(pages, "press").map((p) => p.title)).toEqual(["Press checklist", "Daily press"]);
  });
});

describe("Composer #channel and [[wiki]] pickers", () => {
  test("picks #channel and [[wiki page]] via keyboard, removes chips, preserves @mentions, and submits clean body", async () => {
    const server = newServer();
    const app = await open("/channel/ch_general", "usr_ana", server);
    const field = (await screen.findByRole("textbox", { name: "Write in #general" })) as HTMLTextAreaElement;

    // Trigger # channel picker and navigate with ArrowDown / Enter.
    await app.user.type(field, "Compare #");
    const channelList = await screen.findByRole("listbox", { name: "Channels to reference" });
    const channelOptions = within(channelList).getAllByRole("option");
    expect(channelOptions.length).toBeGreaterThanOrEqual(2);
    await app.user.keyboard("{ArrowDown}{Enter}");

    const chipList = await screen.findByRole("list", { name: "Attached context" });
    expect(within(chipList).getByText("#print-queue")).toBeDefined();
    expect(field.value).toBe("Compare ");

    // Trigger [[ wiki picker (escaped as [[[[ in user-event) and select with Tab.
    await app.user.type(field, "[[[[Press");
    const wikiList = await screen.findByRole("listbox", { name: "Wiki pages to reference" });
    expect(await within(wikiList).findByRole("option", { name: /Press checklist/ })).toBeDefined();
    await app.user.keyboard("{Tab}");
    expect(within(chipList).getByText("Press checklist")).toBeDefined();

    // Remove #print-queue chip, then add #design via pointer click.
    await app.user.click(within(chipList).getByRole("button", { name: "Remove #print-queue" }));
    expect(within(chipList).queryByText("#print-queue") === null).toBe(true);
    await app.user.type(field, "#des");
    const listAgain = await screen.findByRole("listbox", { name: "Channels to reference" });
    await app.user.click(within(listAgain).getByRole("option", { name: /#design/ }));
    expect(within(chipList).getByText("#design")).toBeDefined();

    // Existing @mention routing still detects Scout alongside context chips.
    await app.user.type(field, "@scout check this");
    expect(screen.getByText("Scout will answer")).toBeDefined();

    await app.user.keyboard("{Enter}");
    await waitFor(() =>
      expect(server.calls.some((call) => call.method === "createChannelMessage")).toBe(true),
    );
    const sent = server.calls.find((call) => call.method === "createChannelMessage");
    expect(sent?.params.body).toBe("Compare @scout check this\n\n[[Press checklist]] #design");
    expect(field.value).toBe("");
    expect(screen.queryByRole("list", { name: "Attached context" }) === null).toBe(true);
  });

  test("shows graceful loading and empty states for [[ and # without trapping Enter on unmatched #tokens", async () => {
    const server = newServer();
    const held = server.hold("listWikiPages");
    const app = await open("/channel/ch_general", "usr_ana", server);
    const field = (await screen.findByRole("textbox", { name: "Write in #general" })) as HTMLTextAreaElement;

    // While wiki pages are loading, shows loading notice; Escape dismisses.
    await app.user.type(field, "[[[[");
    const wikiList = await screen.findByRole("listbox", { name: "Wiki pages to reference" });
    expect(within(wikiList).getByText("Loading wiki pages…")).toBeDefined();
    held.release();
    expect(await within(wikiList).findByRole("option", { name: /Press checklist/ })).toBeDefined();
    await app.user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox") === null).toBe(true);

    // Typing an unmatched #token shows empty hint, and Enter still sends the message cleanly.
    await app.user.clear(field);
    await app.user.type(field, "See ticket #9999");
    const emptyList = await screen.findByRole("listbox", { name: "Channels to reference" });
    expect(within(emptyList).getByText("Nothing matches “9999”.")).toBeDefined();
    await app.user.keyboard("{Enter}");
    await waitFor(() =>
      expect(server.calls.some((call) => call.method === "createChannelMessage")).toBe(true),
    );
    expect(server.calls.find((call) => call.method === "createChannelMessage")?.params.body).toBe(
      "See ticket #9999",
    );
  });

  test("disambiguates duplicate-title wiki picks and never introduces unintended @mentions from wiki chip titles", async () => {
    const server = newServer();
    server.wiki.pages.push(
      {
        workspaceId: WS,
        slug: "ops-checklist",
        title: "Checklist",
        folder: "Ops",
        tags: [],
        altTitles: [],
        props: {},
        pinned: false,
        locked: false,
        versions: [
          {
            version: 1,
            title: "Checklist",
            body: "Ops steps",
            author: { type: "person", id: "usr_ana" },
            at: at(-20),
            note: null,
          },
        ],
        deletedAt: null,
        deletedBy: null,
      },
      {
        workspaceId: WS,
        slug: "eng-checklist",
        title: "Checklist",
        folder: "Eng",
        tags: [],
        altTitles: [],
        props: {},
        pinned: false,
        locked: false,
        versions: [
          {
            version: 1,
            title: "Checklist",
            body: "Eng steps",
            author: { type: "person", id: "usr_ana" },
            at: at(-19),
            note: null,
          },
        ],
        deletedAt: null,
        deletedBy: null,
      },
      {
        workspaceId: WS,
        slug: "release-notes-scout",
        title: "Release notes @scout",
        folder: "Print",
        tags: [],
        altTitles: [],
        props: {},
        pinned: false,
        locked: false,
        versions: [
          {
            version: 1,
            title: "Release notes @scout",
            body: "Handoff notes",
            author: { type: "person", id: "usr_ana" },
            at: at(-18),
            note: null,
          },
        ],
        deletedAt: null,
        deletedBy: null,
      },
    );
    const app = await open("/channel/ch_general", "usr_ana", server);
    const field = (await screen.findByRole("textbox", { name: "Write in #general" })) as HTMLTextAreaElement;

    // Pick the Eng/Checklist duplicate-title page.
    await app.user.type(field, "[[[[Checklist");
    const wikiList = await screen.findByRole("listbox", { name: "Wiki pages to reference" });
    await app.user.click(await within(wikiList).findByRole("option", { name: /Checklist.*Eng/ }));
    const chipList = await screen.findByRole("list", { name: "Attached context" });
    expect(within(chipList).getByText("Eng/Checklist")).toBeDefined();

    // Pick a wiki page titled "Release notes @scout": must serialize as bare [[slug]] with zero @scout mention.
    await app.user.type(field, "[[[[Release notes");
    const wikiList2 = await screen.findByRole("listbox", { name: "Wiki pages to reference" });
    await app.user.click(await within(wikiList2).findByRole("option", { name: /Release notes @scout/ }));
    expect(within(chipList).getByText("Release notes @scout")).toBeDefined();
    expect(screen.queryByText("Scout will answer") === null).toBe(true);

    await app.user.keyboard("{Enter}");
    await waitFor(() =>
      expect(server.calls.some((call) => call.method === "createChannelMessage")).toBe(true),
    );
    const sent = server.calls.find((call) => call.method === "createChannelMessage");
    expect(sent?.params.body).toBe("[[eng-checklist|Checklist]] [[release-notes-scout]]");
    expect(parseMentions(String(sent?.params.body ?? ""))).toEqual([]);
  });
});

describe("Generative UI inline cards and realtime cache patching", () => {
  test("renders inline approval card inside a paused live run and settles on Approve / Reject without duplicating message cards", async () => {
    const server = newServer();
    const run1 = server.chat.startRun({
      workspaceId: WS,
      runId: "run_post",
      agentId: "agt_scout",
      channelId: "ch_general",
      initiatedBy: "usr_ana",
    });
    const app = await open("/channel/ch_general", "usr_ana", server);
    const run = await screen.findByRole("region", { name: "Scout at work" });

    // Transition live run to paused_for_approval -> inline ApprovalCard appears for apr_post.
    run1.status = "paused_for_approval";
    await act(async () => {
      server.emit(WS, {
        type: "run.status_changed",
        runId: "run_post",
        agentId: "agt_scout",
        channelId: "ch_general",
        threadId: null,
        status: "paused_for_approval",
      });
    });
    const card = await within(run).findByRole("article", { name: "Post in #print-queue" });
    await app.user.click(within(card).getByRole("button", { name: "Let it send" }));
    await waitFor(() => expect(server.calls.some((call) => call.method === "approveApproval")).toBe(true));
    expect(await within(card).findByText("Approved")).toBeDefined();
    app.unmount();

    // Reject path on a fresh server instance, plus deduplication when a message already renders apr_post.
    const server2 = newServer();
    const run2Active = server2.chat.startRun({
      workspaceId: WS,
      runId: "run_post",
      agentId: "agt_scout",
      channelId: "ch_general",
      initiatedBy: "usr_ana",
    });
    const app2 = await open("/channel/ch_general", "usr_ana", server2);
    const run2 = await screen.findByRole("region", { name: "Scout at work" });
    run2Active.status = "paused_for_approval";
    await act(async () => {
      server2.emit(WS, {
        type: "run.status_changed",
        runId: "run_post",
        agentId: "agt_scout",
        channelId: "ch_general",
        threadId: null,
        status: "paused_for_approval",
      });
    });
    const card2 = await within(run2).findByRole("article", { name: "Post in #print-queue" });
    await app2.user.click(within(card2).getByRole("button", { name: "Reject" }));
    const dialog = await screen.findByRole("dialog");
    await app2.user.click(within(dialog).getByRole("button", { name: "Reject" }));
    await waitFor(() => expect(server2.calls.some((call) => call.method === "rejectApproval")).toBe(true));
    expect(await within(card2).findByText("Rejected")).toBeDefined();
    app2.unmount();

    // Deduplication check: when a message carries meta.approvalId, LiveRuns does not render a second copy.
    const server3 = newServer();
    const run3Active = server3.chat.startRun({
      workspaceId: WS,
      runId: "run_post",
      agentId: "agt_scout",
      channelId: "ch_general",
      initiatedBy: "usr_ana",
    });
    run3Active.status = "paused_for_approval";
    server3.state.messages.push(
      message({
        id: "msg_apr",
        author: { type: "agent", id: "agt_scout" },
        body: "",
        meta: { approvalId: "apr_post" },
      }),
    );
    await open("/channel/ch_general", "usr_ana", server3);
    expect(await screen.findAllByRole("article", { name: "Post in #print-queue" })).toHaveLength(1);
  });

  test("renders live and saved structured tool cards for query_base, code_run, and search with raw fallback", async () => {
    const server = newServer();
    server.chat.startRun({
      workspaceId: WS,
      runId: "run_cards",
      agentId: "agt_scout",
      channelId: "ch_general",
      initiatedBy: "usr_ana",
    });
    const app = await open("/channel/ch_general", "usr_ana", server);
    const run = await screen.findByRole("region", { name: "Scout at work" });
    const base = { runId: "run_cards", agentId: "agt_scout", channelId: "ch_general", threadId: null };

    await act(async () => {
      server.emit(WS, {
        type: "run.tool_call",
        ...base,
        toolUseId: "tu_qb",
        tool: "query_base",
        detail: "Kilns",
      });
      server.emit(WS, {
        type: "run.tool_result",
        ...base,
        toolUseId: "tu_qb",
        tool: "query_base",
        text: '2 rows match.\n{"id":"r1","parentVersion":1,"values":{"Kiln":"A","Temp":1200}}\n{"id":"r2","values":{"Kiln":\n[…cut]',
        isError: false,
      });
      server.emit(WS, { type: "run.tool_call", ...base, toolUseId: "tu_qb", tool: null });

      server.emit(WS, {
        type: "run.tool_call",
        ...base,
        toolUseId: "tu_cr",
        tool: "code_run",
        detail: "rollup",
      });
      server.emit(WS, {
        type: "run.tool_result",
        ...base,
        toolUseId: "tu_cr",
        tool: "code_run",
        text: 'Result:\n{"avgTemp":1200}\n\nConsole:\n[log] computed average',
        isError: false,
      });
      server.emit(WS, { type: "run.tool_call", ...base, toolUseId: "tu_cr", tool: null });

      server.emit(WS, {
        type: "run.tool_call",
        ...base,
        toolUseId: "tu_sr",
        tool: "search",
        detail: "press",
      });
      server.emit(WS, {
        type: "run.tool_result",
        ...base,
        toolUseId: "tu_sr",
        tool: "search",
        text: "[1] wiki · Press checklist · 2026-11-02 · /workspace/workspace_birchwood/wiki/press-checklist\nClean the rollers.",
        isError: false,
      });
      server.emit(WS, { type: "run.tool_call", ...base, toolUseId: "tu_sr", tool: null });
    });

    // What the tools returned shows once the run's line is opened.
    await app.user.click(within(run).getByRole("button", { name: /^Scout/ }));
    const qbCard = await within(run).findByRole("article", { name: "Base query · Kilns" });
    expect(within(qbCard).getByRole("table")).toBeDefined();
    expect(within(qbCard).getByText("1200")).toBeDefined();
    expect(within(qbCard).getByText(/Truncated/)).toBeDefined();
    // Raw output toggle expands the original text.
    await app.user.click(within(qbCard).getByRole("button", { name: "Raw output" }));
    expect(within(qbCard).getByText(/parentVersion/)).toBeDefined();

    const codeCard = within(run).getByRole("article", { name: "Code run · rollup" });
    expect(within(codeCard).getByText(/"avgTemp": 1200/)).toBeDefined();
    expect(within(codeCard).getByText("computed average")).toBeDefined();

    const searchCard = within(run).getByRole("article", { name: "Workspace search · press" });
    expect(within(searchCard).getByRole("link", { name: "Press checklist" }).getAttribute("href")).toBe(
      "/workspace/workspace_birchwood/wiki/press-checklist",
    );
    expect(within(searchCard).getByText("Clean the rollers.")).toBeDefined();

    // Now test SavedSteps structured cards on a completed answer.
    server.chat.endRun("run_cards", [
      {
        seq: 1,
        kind: "tool_call",
        createdAt: at(-2),
        data: { toolUseId: "tu_s1", name: "query_base", input: {} },
      },
      {
        seq: 2,
        kind: "tool_result",
        createdAt: at(-2),
        data: {
          toolUseId: "tu_s1",
          content: '1 rows match.\n{"id":"r1","parentVersion":1,"values":{"Kiln":"Saved Kiln","Temp":1180}}',
        },
      },
    ]);
    const answer = message({
      id: "msg_cards_done",
      author: { type: "agent", id: "agt_scout" },
      body: "Kiln summary ready.",
      runId: "run_cards",
      meta: { toolSteps: 1 },
    });
    server.state.messages.push(answer);
    await act(async () => {
      server.emit(WS, { type: "run.completed", ...base, status: "done", messageId: answer.id });
      server.emit(WS, { type: "message.posted", message: answer }, "ch_general");
    });
    await app.user.click(await screen.findByRole("button", { name: "Took one step" }));
    expect(await screen.findByText("Saved Kiln")).toBeDefined();
  });

  test("realtime message.posted updates channel log with zero redundant listChannelMessages HTTP refetch", async () => {
    const server = newServer();
    server.state.messages.push(message({ id: "msg_init", body: "Initial post" }));
    await open("/channel/ch_general", "usr_ana", server);
    const log = await screen.findByRole("log", { name: "Messages" });
    await within(log).findByText("Initial post");

    // Let initial connection settle before counting.
    await waitFor(() =>
      expect(
        server.calls.filter((call) => call.method === "listChannelMessages").length,
      ).toBeGreaterThanOrEqual(1),
    );
    const callsBefore = server.calls.filter((call) => call.method === "listChannelMessages").length;

    const liveMsg = message({ id: "msg_live_patch", body: "Zero refetch arrival", createdAt: at(1) });
    server.state.messages.push(liveMsg);
    await act(async () => {
      server.emit(WS, { type: "message.posted", message: liveMsg }, "ch_general");
    });

    expect(await within(log).findByText("Zero refetch arrival")).toBeDefined();
    expect(server.calls.filter((call) => call.method === "listChannelMessages").length).toBe(callsBefore);
  });

  test("thread panel keeps inline approval card when an older message carrying that approvalId rolls out of rendered replies", async () => {
    const server = newServer();
    const root = message({
      id: "msg_troot",
      body: "Thread with many replies",
      createdAt: at(-200),
      replyCount: 100,
    });
    server.state.messages.push(root);
    // Start with 100 replies (PAGE): reply #0 carries apr_post so it is initially loaded into useHistory.
    server.state.messages.push(
      message({
        id: "msg_trep_000",
        threadId: "msg_troot",
        author: { type: "agent", id: "agt_scout" },
        body: "Requested approval earlier",
        meta: { approvalId: "apr_post" },
        createdAt: at(-150),
      }),
    );
    for (let i = 1; i <= 99; i += 1) {
      server.state.messages.push(
        message({
          id: `msg_trep_${String(i).padStart(3, "0")}`,
          threadId: "msg_troot",
          body: `Reply ${i}`,
          createdAt: new Date(TEST_NOW.getTime() - (120 - i) * 1000).toISOString(),
        }),
      );
    }
    const threadRun = server.chat.startRun({
      workspaceId: WS,
      runId: "run_post",
      agentId: "agt_scout",
      channelId: "ch_general",
      threadId: "msg_troot",
      initiatedBy: "usr_ana",
    });
    threadRun.status = "paused_for_approval";

    await open("/channel/ch_general?thread=msg_troot", "usr_ana", server);
    const thread = await screen.findByRole("region", { name: "Thread" });
    // Initially msg_trep_000 is rendered, so its message card owns apr_post and LiveRunApprovals deduplicates it.
    expect(await within(thread).findByText("Requested approval earlier")).toBeDefined();
    expect(await within(thread).findAllByRole("article", { name: "Post in #print-queue" })).toHaveLength(1);
    const liveRun = await within(thread).findByRole("region", { name: "Scout at work" });
    expect(within(liveRun).queryByRole("article", { name: "Post in #print-queue" }) === null).toBe(true);

    // A 101st live reply pushes msg_trep_000 out of rendered `replies` while keeping it in useHistory's `messages`.
    const overflowReply = message({
      id: "msg_trep_100",
      threadId: "msg_troot",
      body: "Reply 100 pushes oldest out",
      createdAt: at(1),
    });
    server.state.messages.push(overflowReply);
    await act(async () => {
      server.emit(WS, { type: "message.posted", message: overflowReply }, "ch_general");
    });
    expect(await within(thread).findByText("Reply 100 pushes oldest out")).toBeDefined();
    expect(within(thread).queryByText("Requested approval earlier") === null).toBe(true);
    // LiveRunApprovals now surfaces apr_post since msg_trep_000 is no longer rendered.
    expect(await within(liveRun).findByRole("article", { name: "Post in #print-queue" })).toBeDefined();
  });

  test("shows a retry control when listApprovals fails on a paused live run and loads the card on retry", async () => {
    const server = newServer();
    server.force("listApprovals", { kind: "error", status: 500, code: "internal" }, Number.POSITIVE_INFINITY);
    const run = server.chat.startRun({
      workspaceId: WS,
      runId: "run_post",
      agentId: "agt_scout",
      channelId: "ch_general",
      initiatedBy: "usr_ana",
    });
    run.status = "paused_for_approval";

    const app = await open("/channel/ch_general", "usr_ana", server);
    const live = await screen.findByRole("region", { name: "Scout at work" });
    const retry = await within(live).findByRole("button", { name: "Retry" });

    server.unforce("listApprovals");
    await app.user.click(retry);
    expect(await within(live).findByRole("article", { name: "Post in #print-queue" })).toBeDefined();
  });

  test("expands full received raw output beyond 4,000 characters in both RawToggle and RawToolCard", async () => {
    const server = newServer();
    server.chat.startRun({
      workspaceId: WS,
      runId: "run_long_raw",
      agentId: "agt_scout",
      channelId: "ch_general",
      initiatedBy: "usr_ana",
    });
    const app = await open("/channel/ch_general", "usr_ana", server);
    const run = await screen.findByRole("region", { name: "Scout at work" });
    const base = { runId: "run_long_raw", agentId: "agt_scout", channelId: "ch_general", threadId: null };
    const longStructured = `1 rows match.\n{"id":"r1","values":{"Note":"${"A".repeat(4200)}END_STRUCTURED"}}`;
    const longPlainRaw = `${"B".repeat(4200)}END_PLAIN_RAW`;

    await act(async () => {
      server.emit(WS, {
        type: "run.tool_call",
        ...base,
        toolUseId: "tu_ls",
        tool: "query_base",
        detail: "Big",
      });
      server.emit(WS, {
        type: "run.tool_result",
        ...base,
        toolUseId: "tu_ls",
        tool: "query_base",
        text: longStructured,
        isError: false,
      });
      server.emit(WS, { type: "run.tool_call", ...base, toolUseId: "tu_ls", tool: null });

      server.emit(WS, {
        type: "run.tool_call",
        ...base,
        toolUseId: "tu_lr",
        tool: "query_base",
        detail: "Err",
      });
      server.emit(WS, {
        type: "run.tool_result",
        ...base,
        toolUseId: "tu_lr",
        tool: "query_base",
        text: longPlainRaw,
        isError: true,
      });
      server.emit(WS, { type: "run.tool_call", ...base, toolUseId: "tu_lr", tool: null });
    });

    // What the tools returned shows once the run's line is opened.
    await app.user.click(within(run).getByRole("button", { name: /^Scout/ }));
    // Structured card: RawToggle opens 4,000-char preview first, then expands to full raw string.
    const bigCard = await within(run).findByRole("article", { name: "Base query · Big" });
    await app.user.click(within(bigCard).getByRole("button", { name: "Raw output" }));
    expect(within(bigCard).queryByText(/END_STRUCTURED/) === null).toBe(true);
    await app.user.click(within(bigCard).getByRole("button", { name: "Show full raw output" }));
    expect(within(bigCard).getByText(/END_STRUCTURED/)).toBeDefined();
    await app.user.click(within(bigCard).getByRole("button", { name: "Show less" }));
    expect(within(bigCard).queryByText(/END_STRUCTURED/) === null).toBe(true);

    // RawToolCard: shows 4,000-char preview initially, then expands to full raw string.
    const rawCard = within(run).getByRole("article", { name: "Base query · Err" });
    expect(within(rawCard).queryByText(/END_PLAIN_RAW/) === null).toBe(true);
    await app.user.click(within(rawCard).getByRole("button", { name: "Show full raw output" }));
    expect(within(rawCard).getByText(/END_PLAIN_RAW/)).toBeDefined();
  });

  test("thread panel keeps inline approval actions visible when a history refresh fails after an earlier load", async () => {
    const server = newServer();
    const root = message({
      id: "msg_troot_err",
      body: "Thread before refresh error",
      createdAt: at(-20),
      replyCount: 1,
    });
    const approvalReply = message({
      id: "msg_trep_apr",
      threadId: "msg_troot_err",
      author: { type: "agent", id: "agt_scout" },
      body: "Waiting on approval",
      meta: { approvalId: "apr_post" },
      createdAt: at(-10),
    });
    server.state.messages.push(root, approvalReply);
    const threadRun = server.chat.startRun({
      workspaceId: WS,
      runId: "run_post",
      agentId: "agt_scout",
      channelId: "ch_general",
      threadId: "msg_troot_err",
      initiatedBy: "usr_ana",
    });
    threadRun.status = "paused_for_approval";

    const app = await open("/channel/ch_general?thread=msg_troot_err", "usr_ana", server);
    const thread = await screen.findByRole("region", { name: "Thread" });
    const liveRun = await within(thread).findByRole("region", { name: "Scout at work" });

    // Initially the reply renders apr_post and LiveRunApprovals deduplicates it.
    expect(await within(thread).findByText("Waiting on approval")).toBeDefined();
    expect(await within(thread).findAllByRole("article", { name: "Post in #print-queue" })).toHaveLength(1);
    expect(within(liveRun).queryByRole("article", { name: "Post in #print-queue" }) === null).toBe(true);

    // Now fail thread history refreshes: ThreadPanel switches to its error branch and hides the log,
    // so LiveRunApprovals must surface the Approve card instead of leaving zero approval controls.
    server.force(
      "listChannelMessages",
      { kind: "error", status: 500, code: "internal" },
      Number.POSITIVE_INFINITY,
      (params) => params.threadId === "msg_troot_err",
    );
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries();
    });

    expect(await within(thread).findByRole("alert")).toBeDefined();
    expect(within(thread).queryByText("Waiting on approval") === null).toBe(true);
    const fallbackCard = await within(liveRun).findByRole("article", { name: "Post in #print-queue" });
    expect(within(fallbackCard).getByRole("button", { name: "Let it send" })).toBeDefined();
  });

  test("channel history keeps inline approval actions visible when a forced history refresh fails", async () => {
    const server = newServer();
    server.state.messages.push(
      message({
        id: "msg_chan_apr",
        author: { type: "agent", id: "agt_scout" },
        body: "Channel approval message",
        meta: { approvalId: "apr_post" },
        createdAt: at(-10),
      }),
    );
    const channelRun = server.chat.startRun({
      workspaceId: WS,
      runId: "run_post",
      agentId: "agt_scout",
      channelId: "ch_general",
      initiatedBy: "usr_ana",
    });
    channelRun.status = "paused_for_approval";

    const app = await open("/channel/ch_general", "usr_ana", server);
    const liveRun = await screen.findByRole("region", { name: "Scout at work" });

    // Initially the channel message renders apr_post and LiveRuns deduplicates it.
    expect(await screen.findByText("Channel approval message")).toBeDefined();
    expect(await screen.findAllByRole("article", { name: "Post in #print-queue" })).toHaveLength(1);
    expect(within(liveRun).queryByRole("article", { name: "Post in #print-queue" }) === null).toBe(true);

    // Force channel history refresh to fail: History shows ScreenError (hiding MessageLog) while
    // keeping LiveRuns rendered with EMPTY_APPROVAL_IDS so the Approve button stays actionable.
    server.force(
      "listChannelMessages",
      { kind: "error", status: 500, code: "internal" },
      Number.POSITIVE_INFINITY,
    );
    await act(async () => {
      await app.runtime.queryClient.invalidateQueries();
    });

    expect(await screen.findByText("The messages didn't load")).toBeDefined();
    expect(screen.queryByText("Channel approval message") === null).toBe(true);
    const liveAfterError = await screen.findByRole("region", { name: "Scout at work" });
    const fallbackCard = await within(liveAfterError).findByRole("article", {
      name: "Post in #print-queue",
    });
    expect(within(fallbackCard).getByRole("button", { name: "Let it send" })).toBeDefined();
  });
});
