import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { RiskTracker } from "@vanr/engine/effects";
import { newId } from "@vanr/engine/ids";
import { contextWindowOf, DEFAULT_CONTEXT_WINDOW, MODELS } from "@vanr/engine/models/catalog";
import type { ModelMessage } from "@vanr/engine/models/types";
import { and, eq } from "drizzle-orm";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { createWorkspace, joinWorkspace } from "../members";
import { deleteMessage, forgetMessageText, postMessage } from "../messages";
import type { RunningServer } from "../server";
import {
  archiveCompactedSpan,
  archiveCompactedSpanWithRetry,
  assertValidToolPairing,
  type CompactionEntry,
  compactMessages,
  computeHistoryBudget,
  countMessageTokens,
  HISTORY_FETCH_LIMIT,
  hasRequesterScopedBlocks,
} from "./compaction";
import { BUILTIN_TOOLS, recallCompactedHistory, runTool, type ToolContext } from "./tools";

const textMsg = (role: "user" | "assistant", text: string): ModelMessage => ({
  role,
  content: [{ type: "text", text }],
});

const entry = (message: ModelMessage, iso?: string): CompactionEntry => ({
  message,
  ...(iso ? { createdAt: iso } : {}),
});

describe("catalog contextWindow", () => {
  test("every catalog model defines a positive contextWindow and unknown models use the safe fallback", () => {
    for (const m of MODELS) {
      expect(m.contextWindow).toBeGreaterThanOrEqual(128_000);
      expect(contextWindowOf(m.id)).toBe(m.contextWindow);
    }
    expect(contextWindowOf("unknown-model-xyz")).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(HISTORY_FETCH_LIMIT).toBe(200);
  });

  test("computeHistoryBudget reserves output, system, and tool tokens against contextWindow", async () => {
    const budgetSmall = await computeHistoryBudget({
      model: "z-ai/glm-5.3-flash",
      maxOutputTokens: 16_000,
      system: "You are a helpful assistant.",
      tools: [],
    });
    const budgetLarge = await computeHistoryBudget({
      model: "gemini-4-neon",
      maxOutputTokens: 16_000,
      system: "You are a helpful assistant.",
      tools: [],
    });
    expect(budgetSmall).toBeGreaterThan(50_000);
    expect(budgetSmall).toBeLessThan(128_000);
    expect(budgetLarge).toBeGreaterThan(budgetSmall * 5);
  });
});

describe("deterministic context compaction", () => {
  test("keeps up to 200 messages untouched when within budget", async () => {
    const entries: CompactionEntry[] = [];
    for (let i = 0; i < 60; i++) {
      entries.push(
        entry(
          textMsg(i % 2 === 0 ? "user" : "assistant", `Turn ${i}: short note`),
          `2026-12-01T10:${String(i % 60).padStart(2, "0")}:00Z`,
        ),
      );
    }
    const res = await compactMessages({ entries, budgetTokens: 10_000 });
    expect(res.compacted).toBe(false);
    expect(res.omittedMessages).toBe(0);
    expect(res.prunedToolResults).toBe(0);
    expect(res.messages).toHaveLength(60);
    assertValidToolPairing(res.messages);
  });

  test("Phase 1 prunes bulky stale tool_result bodies first while strictly preserving tool_use/tool_result pairing", async () => {
    const bigPayload = "search hit line detailing quarterly kiln metrics and temperatures. ".repeat(80);
    const recentPayload = "recent important tool output that should stay intact when stale pruning suffices.";
    const entries: CompactionEntry[] = [
      entry(textMsg("user", "Check the kiln logs"), "2026-12-01T09:00:00Z"),
      entry(
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: "tu_old", name: "search_wiki", input: { q: "kiln" }, toolset: "wiki" },
          ],
        },
        "2026-12-01T09:00:05Z",
      ),
      entry(
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              toolUseId: "tu_old",
              content: bigPayload,
              isError: false,
              toolset: "wiki",
              searchResults: [
                { type: "search_result", source: "/wiki/kiln", title: "Kiln", texts: [bigPayload] },
              ],
              images: [{ mediaType: "image/png", data: "AAAA" }],
            },
          ],
        },
        "2026-12-01T09:00:06Z",
      ),
      entry(
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu_new", name: "read_file", input: { id: "f1" } }],
        },
        "2026-12-01T09:01:00Z",
      ),
      entry(
        {
          role: "user",
          content: [{ type: "tool_result", toolUseId: "tu_new", content: recentPayload, isError: false }],
        },
        "2026-12-01T09:01:01Z",
      ),
    ];

    const res = await compactMessages({
      entries,
      budgetTokens: 450,
      keepRecentToolTurns: 1,
    });

    expect(res.compacted).toBe(true);
    expect(res.omittedMessages).toBe(0);
    expect(res.prunedToolResults).toBe(1);
    expect(res.tokensAfter).toBeLessThanOrEqual(450);
    expect(res.messages).toHaveLength(5);
    assertValidToolPairing(res.messages);

    const oldResult = res.messages[2]?.content[0];
    expect(oldResult?.type).toBe("tool_result");
    if (oldResult?.type === "tool_result") {
      expect(oldResult.toolUseId).toBe("tu_old");
      expect(oldResult.toolset).toBe("wiki");
      expect(oldResult.isError).toBe(false);
      expect(oldResult.images).toBeUndefined();
      expect(oldResult.searchResults).toBeUndefined();
      expect(oldResult.content).toContain("[pruned tool_result: tool=search_wiki, id=tu_old");
      expect(oldResult.content).toContain("searchResults=1");
      expect(oldResult.content).toContain("images=1");
    }

    const recentResult = res.messages[4]?.content[0];
    expect(recentResult?.type).toBe("tool_result");
    if (recentResult?.type === "tool_result") {
      expect(recentResult.content).toBe(recentPayload);
    }
  });

  test("Phase 2 drops oldest turns with deterministic chronological header and never orphans tool_result", async () => {
    const entries: CompactionEntry[] = [
      entry(textMsg("user", `Old question one ${"alpha ".repeat(80)}`), "2026-12-01T08:00:00Z"),
      entry(
        { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "lookup", input: { id: 1 } }] },
        "2026-12-01T08:01:00Z",
      ),
      entry(
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              toolUseId: "tu_1",
              content: `result one ${"beta ".repeat(80)}`,
              isError: false,
            },
          ],
        },
        "2026-12-01T08:01:05Z",
      ),
      entry(textMsg("assistant", `Old answer one ${"gamma ".repeat(80)}`), "2026-12-01T08:02:00Z"),
      entry(textMsg("user", `Mid question two ${"delta ".repeat(80)}`), "2026-12-02T14:30:00Z"),
      entry(textMsg("assistant", `Mid answer two ${"epsilon ".repeat(80)}`), "2026-12-02T14:31:00Z"),
      entry(textMsg("user", "Latest question that must remain"), "2026-12-03T09:15:00Z"),
    ];

    const res1 = await compactMessages({ entries, budgetTokens: 160 });
    const res2 = await compactMessages({ entries, budgetTokens: 160 });

    // 100% deterministic
    expect(res1).toEqual(res2);
    expect(res1.compacted).toBe(true);
    expect(res1.omittedMessages).toBe(6);
    expect(res1.messages).toHaveLength(1);
    assertValidToolPairing(res1.messages);

    const first = res1.messages[0];
    expect(first?.role).toBe("user");
    const firstText = first?.content[0];
    expect(firstText?.type).toBe("text");
    if (firstText?.type === "text") {
      expect(firstText.text).toContain("omitted 6 earlier message(s)");
      expect(firstText.text).toContain("2026-12-01T08:00:00Z to 2026-12-02T14:31:00Z");
    }
    const secondBlock = first?.content[1];
    expect(secondBlock).toEqual({ type: "text", text: "Latest question that must remain" });
  });

  test("drops whole assistant(tool_use)+user(tool_result) pairs inside a single long tool-using turn without breaking pairing", async () => {
    const entries: CompactionEntry[] = [
      entry(textMsg("user", "Run multi-step audit"), "2026-12-03T10:00:00Z"),
      entry(
        { role: "assistant", content: [{ type: "tool_use", id: "tu_a", name: "step_a", input: { n: 1 } }] },
        "2026-12-03T10:01:00Z",
      ),
      entry(
        {
          role: "user",
          content: [
            { type: "tool_result", toolUseId: "tu_a", content: "output A ".repeat(120), isError: false },
          ],
        },
        "2026-12-03T10:01:05Z",
      ),
      entry(
        { role: "assistant", content: [{ type: "tool_use", id: "tu_b", name: "step_b", input: { n: 2 } }] },
        "2026-12-03T10:02:00Z",
      ),
      entry(
        {
          role: "user",
          content: [
            { type: "tool_result", toolUseId: "tu_b", content: "output B ".repeat(120), isError: false },
          ],
        },
        "2026-12-03T10:02:05Z",
      ),
      entry(
        { role: "assistant", content: [{ type: "tool_use", id: "tu_c", name: "step_c", input: { n: 3 } }] },
        "2026-12-03T10:03:00Z",
      ),
      entry(
        {
          role: "user",
          content: [{ type: "tool_result", toolUseId: "tu_c", content: "final output C", isError: false }],
        },
        "2026-12-03T10:03:05Z",
      ),
    ];

    const res = await compactMessages({ entries, budgetTokens: 150, keepRecentToolTurns: 1 });
    expect(res.compacted).toBe(true);
    expect(res.omittedMessages).toBeGreaterThanOrEqual(2);
    assertValidToolPairing(res.messages);
    // Opening user prompt and final tool pair remain intact
    expect(res.messages[0]?.role).toBe("user");
    const lastResult = res.messages.at(-1)?.content[0];
    expect(lastResult?.type === "tool_result" && lastResult.toolUseId).toBe("tu_c");
  });

  test("assertValidToolPairing rejects orphaned tool_result and unmatched tool_use", () => {
    expect(() =>
      assertValidToolPairing([
        {
          role: "user",
          content: [{ type: "tool_result", toolUseId: "tu_orphan", content: "x", isError: false }],
        },
      ]),
    ).toThrow(/orphaned tool_result/);

    expect(() =>
      assertValidToolPairing([
        textMsg("user", "hi"),
        { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "x", input: {} }] },
        textMsg("user", "no tool result here"),
      ]),
    ).toThrow(/no matching tool_result/);
  });

  test("counts provider-resent ModelMessage.raw blocks (Anthropic thinking + pi-ai turn.message) and triggers compaction", async () => {
    const bigThinking = "deep chain of thought reasoning over historical records. ".repeat(120);
    const anthropicWithRaw: ModelMessage = {
      role: "assistant",
      content: [{ type: "text", text: "Short visible answer." }],
      raw: [
        { type: "thinking", thinking: bigThinking, signature: "sig_123" },
        { type: "text", text: "Short visible answer." },
      ],
    };
    const piWithRaw: ModelMessage = {
      role: "assistant",
      content: [{ type: "text", text: "Short pi answer." }],
      raw: {
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: bigThinking },
            { type: "text", text: "Short pi answer." },
          ],
        },
        callIds: {},
      },
    };
    const plainTokens = await countMessageTokens({ role: "assistant", content: anthropicWithRaw.content });
    const anthropicTokens = await countMessageTokens(anthropicWithRaw);
    const piTokens = await countMessageTokens(piWithRaw);
    expect(anthropicTokens).toBeGreaterThan(plainTokens * 10);
    expect(piTokens).toBeGreaterThan(plainTokens * 10);

    const res = await compactMessages({
      entries: [
        entry(textMsg("user", "Earlier prompt"), "2026-12-01T10:00:00Z"),
        entry(anthropicWithRaw, "2026-12-01T10:01:00Z"),
        entry(textMsg("user", "Follow-up prompt"), "2026-12-01T10:02:00Z"),
      ],
      budgetTokens: 200,
    });
    expect(res.compacted).toBe(true);
    expect(res.omittedMessages).toBe(2);
    expect(res.tokensAfter).toBeLessThanOrEqual(200);
    assertValidToolPairing(res.messages);
  });

  test("drops old conversation turns BEFORE pruning freshly arrived unconsumed tool_result blocks", async () => {
    const freshOutput = `fresh file contents: ${"important detail beyond 120 chars ".repeat(25)}`;
    const entries: CompactionEntry[] = [
      entry(textMsg("user", `Old topic 1 ${"filler ".repeat(140)}`), "2026-12-01T08:00:00Z"),
      entry(textMsg("assistant", `Old reply 1 ${"filler ".repeat(140)}`), "2026-12-01T08:01:00Z"),
      entry(textMsg("user", "Read the latest spec"), "2026-12-03T12:00:00Z"),
      entry(
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu_fresh", name: "read_file", input: { id: "f1" } }],
        },
        "2026-12-03T12:00:05Z",
      ),
      entry(
        {
          role: "user",
          content: [{ type: "tool_result", toolUseId: "tu_fresh", content: freshOutput, isError: false }],
        },
        "2026-12-03T12:00:06Z",
      ),
    ];

    const res = await compactMessages({
      entries,
      budgetTokens: 320,
      keepRecentToolTurns: 1,
    });

    expect(res.compacted).toBe(true);
    expect(res.omittedMessages).toBe(2);
    expect(res.prunedToolResults).toBe(0);
    assertValidToolPairing(res.messages);
    const freshBlock = res.messages.at(-1)?.content[0];
    expect(freshBlock?.type).toBe("tool_result");
    if (freshBlock?.type === "tool_result") {
      expect(freshBlock.content).toBe(freshOutput);
    }
  });

  test("Phase 2b pair-drop loop accounts for omission header tokens so result fits within budget", async () => {
    const pair = (id: string): CompactionEntry[] => [
      entry({ role: "assistant", content: [{ type: "tool_use", id, name: "x", input: {} }] }),
      entry({
        role: "user",
        content: [{ type: "tool_result", toolUseId: id, content: "r", isError: false }],
      }),
    ];
    const entries: CompactionEntry[] = [
      entry(textMsg("user", "q")),
      ...pair("tu_1"),
      ...pair("tu_2"),
      ...pair("tu_3"),
    ];
    const res = await compactMessages({
      entries,
      budgetTokens: 110,
      keepRecentToolTurns: 1,
      tokenCounter: (s) => s.length,
    });
    expect(res.tokensAfter).toBeLessThanOrEqual(110);
    expect(res.omittedMessages).toBe(4);
    expect(res.messages).toHaveLength(3);
    assertValidToolPairing(res.messages);
    const lastBlock = res.messages.at(-1)?.content[0];
    expect(lastBlock?.type === "tool_result" && lastBlock.toolUseId).toBe("tu_3");
  });

  test("preserves createdAt on compacted entries so subsequent compactions report accurate omitted time ranges", async () => {
    const entries: CompactionEntry[] = [
      entry(textMsg("user", `Turn 1 ${"alpha ".repeat(80)}`), "2026-12-01T08:00:00Z"),
      entry(textMsg("assistant", `Reply 1 ${"beta ".repeat(80)}`), "2026-12-01T08:05:00Z"),
      entry(textMsg("user", `Turn 2 ${"gamma ".repeat(80)}`), "2026-12-02T10:00:00Z"),
      entry(textMsg("assistant", `Reply 2 ${"delta ".repeat(80)}`), "2026-12-02T10:05:00Z"),
      entry(textMsg("user", "Turn 3 kept"), "2026-12-03T12:00:00Z"),
    ];

    const first = await compactMessages({ entries, budgetTokens: 320 });
    expect(first.omittedMessages).toBe(2);
    expect(first.entries[0]?.createdAt).toBe("2026-12-02T10:00:00Z");
    expect(first.entries[1]?.createdAt).toBe("2026-12-02T10:05:00Z");
    expect(first.entries[2]?.createdAt).toBe("2026-12-03T12:00:00Z");

    const second = await compactMessages({
      entries: [
        ...first.entries,
        entry(textMsg("assistant", "Reply 3"), "2026-12-03T12:01:00Z"),
        entry(textMsg("user", "Turn 4"), "2026-12-03T12:02:00Z"),
      ],
      budgetTokens: 120,
    });
    expect(second.omittedMessages).toBeGreaterThanOrEqual(2);
    const headerBlock = second.messages[0]?.content[0];
    expect(headerBlock?.type).toBe("text");
    if (headerBlock?.type === "text") {
      expect(headerBlock.text).toContain("2026-12-02T10:00:00Z");
    }
  });

  test("Phase 2b scans past non-tool assistant messages at working[1] while keeping working[0] and final pair intact", async () => {
    const pair = (id: string): CompactionEntry[] => [
      entry({ role: "assistant", content: [{ type: "tool_use", id, name: "search", input: { q: id } }] }),
      entry({
        role: "user",
        content: [{ type: "tool_result", toolUseId: id, content: "ok", isError: false }],
      }),
    ];
    const entries: CompactionEntry[] = [
      entry(textMsg("user", "Initial user request")),
      // Non-tool assistant message sitting at working[1] (e.g. tool-search pause / commentary)
      entry(textMsg("assistant", "Checking tool registry...")),
      ...pair("tu_old_1"),
      ...pair("tu_old_2"),
      ...pair("tu_final"),
    ];
    const res = await compactMessages({
      entries,
      budgetTokens: 210,
      keepRecentToolTurns: 1,
      tokenCounter: (s) => s.length,
    });
    expect(res.omittedMessages).toBeGreaterThanOrEqual(2);
    expect(res.tokensAfter).toBeLessThanOrEqual(210);
    assertValidToolPairing(res.messages);
    // working[0] and final pair tu_final remain intact
    expect(res.messages[0]?.role).toBe("user");
    const lastBlock = res.messages.at(-1)?.content[0];
    expect(lastBlock?.type === "tool_result" && lastBlock.toolUseId).toBe("tu_final");
  });

  test("pruneAt updates projected tokens per block and stops pruning once budget is met", async () => {
    const bodyA = `alpha ${"A".repeat(800)}`;
    const bodyB = `beta ${"B".repeat(800)}`;
    const entries: CompactionEntry[] = [
      entry(textMsg("user", "Run two tools")),
      entry({
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_a", name: "read", input: { p: "a" } },
          { type: "tool_use", id: "tu_b", name: "read", input: { p: "b" } },
        ],
      }),
      entry({
        role: "user",
        content: [
          { type: "tool_result", toolUseId: "tu_a", content: bodyA, isError: false },
          { type: "tool_result", toolUseId: "tu_b", content: bodyB, isError: false },
        ],
      }),
    ];
    // Budget comfortably fits if only block A is pruned while keeping block B completely intact!
    const res = await compactMessages({
      entries,
      budgetTokens: 1300,
      keepRecentToolTurns: 0,
      tokenCounter: (s) => s.length,
    });
    expect(res.prunedToolResults).toBe(1);
    expect(res.tokensAfter).toBeLessThanOrEqual(1300);
    const results = res.messages[2]?.content;
    expect(results?.[0]?.type === "tool_result" && results[0].content.startsWith("[pruned tool_result")).toBe(
      true,
    );
    expect(results?.[1]?.type === "tool_result" && results[1].content).toBe(bodyB);
  });

  test("Phase 2a never splits at a mid-turn inbox steer appended after user(tool_result)", async () => {
    const entries: CompactionEntry[] = [entry(textMsg("user", "Investigate the failing service logs"))];
    for (let i = 1; i <= 13; i++) {
      entries.push(
        entry({
          role: "assistant",
          content: [{ type: "tool_use", id: `tu_${i}`, name: "read_log", input: { step: i } }],
        }),
        entry({
          role: "user",
          content: [
            {
              type: "tool_result",
              toolUseId: `tu_${i}`,
              content: `log output ${i} ${"x".repeat(180)}`,
              isError: false,
            },
          ],
        }),
      );
    }
    // Mid-turn inbox steer appended directly after the 13th `user(tool_result)` (no non-tool assistant reply yet!)
    entries.push(entry(textMsg("user", "Please keep it short")));

    const res = await compactMessages({
      entries,
      budgetTokens: 900,
      keepRecentToolTurns: 1,
      tokenCounter: (s) => s.length,
    });
    expect(res.compacted).toBe(true);
    expect(res.tokensAfter).toBeLessThanOrEqual(900);
    assertValidToolPairing(res.messages);
    // Original turn prompt, final unread tool result (tu_13), AND the steer MUST all survive!
    const firstText = res.messages[0]?.content.find(
      (c) => c.type === "text" && c.text.includes("Investigate"),
    );
    expect(firstText).toBeDefined();
    const hasFinalToolResult = res.messages.some((m) =>
      m.content.some((c) => c.type === "tool_result" && c.toolUseId === "tu_13"),
    );
    expect(hasFinalToolResult).toBe(true);
    const lastText = res.messages.at(-1)?.content[0];
    expect(lastText?.type === "text" && lastText.text).toBe("Please keep it short");
  });

  test("Phase 2a never treats a tool-search pause (incompleteTurn: true) before a steer as a turn boundary", async () => {
    const budget = await computeHistoryBudget({
      model: "z-ai/glm-5.3-flash",
      maxOutputTokens: 100_000,
      system: "You are a helpful workspace assistant.",
      tools: [],
    });
    // Use production tokenizer (`estimateTokens`, no custom `tokenCounter`) and real catalog budget.
    const activePrompt = `Investigate production incident #42: ${"detailed stack trace and metric context ".repeat(900)}`;
    const toolResultBody = `tool output payload: ${"service telemetry line with latency and error code ".repeat(700)}`;
    const entries: CompactionEntry[] = [
      entry(textMsg("user", activePrompt), "2026-12-03T12:00:00Z"),
      entry(
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu_pause_1", name: "fetch_logs", input: { svc: "api" } }],
        },
        "2026-12-03T12:00:05Z",
      ),
      entry(
        {
          role: "user",
          content: [
            { type: "tool_result", toolUseId: "tu_pause_1", content: toolResultBody, isError: false },
          ],
        },
        "2026-12-03T12:00:06Z",
      ),
      // Runtime `result.stop === "pause"` pushes an assistant frame with NO `tool_use` and `incompleteTurn: true`.
      {
        message: textMsg("assistant", "Searching additional tools..."),
        createdAt: "2026-12-03T12:00:07Z",
        incompleteTurn: true,
      },
      entry(textMsg("user", "Focus only on 5xx responses"), "2026-12-03T12:00:08Z"),
    ];

    const res = await compactMessages({
      entries,
      budgetTokens: budget,
      keepRecentToolTurns: 1,
    });

    expect(res.tokensBefore).toBeGreaterThan(budget);
    expect(res.tokensAfter).toBeLessThanOrEqual(budget);
    expect(res.omittedMessages).toBe(0);
    assertValidToolPairing(res.messages);
    const firstText = res.messages[0]?.content.find(
      (c) => c.type === "text" && c.text.includes("Investigate production incident #42"),
    );
    expect(firstText).toBeDefined();
    const hasToolResultBlock = res.messages.some((m) =>
      m.content.some((c) => c.type === "tool_result" && c.toolUseId === "tu_pause_1"),
    );
    expect(hasToolResultBlock).toBe(true);
    const lastText = res.messages.at(-1)?.content[0];
    expect(lastText?.type === "text" && lastText.text).toBe("Focus only on 5xx responses");
  });

  test("returns lossless original archivedEntries for both dropped turns and pruned tool results", async () => {
    const bigToolOutput = `EXACT_SECRET_AUDIT_MARKER_42: ${"kiln metric row ".repeat(90)}`;
    const entries: CompactionEntry[] = [
      entry(textMsg("user", `Old opening question ${"alpha ".repeat(80)}`), "2026-12-01T08:00:00Z"),
      entry(textMsg("assistant", `Old opening answer ${"beta ".repeat(80)}`), "2026-12-01T08:01:00Z"),
      entry(textMsg("user", "Inspect kiln audit"), "2026-12-02T09:00:00Z"),
      entry(
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu_k1", name: "read_log", input: { id: 1 } }],
        },
        "2026-12-02T09:00:05Z",
      ),
      entry(
        {
          role: "user",
          content: [{ type: "tool_result", toolUseId: "tu_k1", content: bigToolOutput, isError: false }],
        },
        "2026-12-02T09:00:06Z",
      ),
      entry(
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu_k2", name: "read_log", input: { id: 2 } }],
        },
        "2026-12-02T09:01:00Z",
      ),
      entry(
        {
          role: "user",
          content: [
            { type: "tool_result", toolUseId: "tu_k2", content: "recent small result", isError: false },
          ],
        },
        "2026-12-02T09:01:01Z",
      ),
    ];

    const res = await compactMessages({ entries, budgetTokens: 320, keepRecentToolTurns: 1 });
    expect(res.compacted).toBe(true);
    expect(res.archivedEntries.length).toBeGreaterThanOrEqual(2);
    expect(res.archivedTokenCount).toBeGreaterThan(0);
    expect(res.archiveSummary).toContain("Context compacted");
    // Exact pre-pruning tool_result content MUST be preserved losslessly in archivedEntries!
    const archivedJson = JSON.stringify(res.archivedEntries);
    expect(archivedJson).toContain("EXACT_SECRET_AUDIT_MARKER_42");
    expect(archivedJson).toContain("Old opening question");
  });
});

describe("lossless compaction archives & recall_compacted_history isolation", () => {
  let server: RunningServer;
  let workspaceA: string;
  let workspaceB: string;
  let anaId: string;
  let betoId: string;
  let agentA: typeof schema.agents.$inferSelect;
  let channelA: typeof schema.channels.$inferSelect;
  let channelB: typeof schema.channels.$inferSelect;
  let channelSource: typeof schema.channels.$inferSelect;
  let channelOtherWs: typeof schema.channels.$inferSelect;

  beforeAll(async () => {
    server = await startTestServer();
    const ana = await signedIn(server, "Ana", "ana@compaction.test");
    const beto = await signedIn(server, "Beto", "beto@compaction.test");
    anaId = ana.user.id;
    betoId = beto.user.id;
    ({ workspaceId: workspaceA } = await createWorkspace(server.deps.db, {
      name: "CompA",
      context: "",
      user: ana.user,
    }));
    await joinWorkspace(server.deps.db, {
      workspaceId: workspaceA,
      userId: betoId,
      name: "Beto",
      role: "member",
    });
    ({ workspaceId: workspaceB } = await createWorkspace(server.deps.db, {
      name: "CompB",
      context: "",
      user: ana.user,
    }));
    const [ag] = await server.deps.db
      .insert(schema.agents)
      .values({
        id: newId("agt"),
        workspaceId: workspaceA,
        name: "Archivist",
        handle: "archivist",
        model: "claude-haiku-5-5",
        ownerUserId: anaId,
        appearance: { color: "blue", eyes: "dot", adornment: "none" },
      })
      .returning();
    if (!ag) throw new Error("missing agent");
    agentA = ag;
    const [cA, cB, cSrc] = await server.deps.db
      .insert(schema.channels)
      .values([
        { id: newId("ch"), workspaceId: workspaceA, name: "chan-a", visibility: "public" },
        { id: newId("ch"), workspaceId: workspaceA, name: "chan-b", visibility: "public" },
        { id: newId("ch"), workspaceId: workspaceA, name: "chan-src", visibility: "private" },
      ])
      .returning();
    if (!cA || !cB || !cSrc) throw new Error("missing channels");
    channelA = cA;
    channelB = cB;
    channelSource = cSrc;
    const [cOther] = await server.deps.db
      .insert(schema.channels)
      .values({ id: newId("ch"), workspaceId: workspaceB, name: "chan-other", visibility: "public" })
      .returning();
    if (!cOther) throw new Error("missing other channel");
    channelOtherWs = cOther;
  }, SERVER_TEST_MS);

  afterAll(() => server.stop(), SERVER_TEST_MS);

  const ctxFor = (opts: {
    workspaceId?: string;
    agent?: typeof schema.agents.$inferSelect;
    channel?: typeof schema.channels.$inferSelect;
    threadId?: string | null;
    runId?: string;
    draftFor?: string | null;
    sourceChannelId?: string | null;
  }): ToolContext => ({
    deps: server.deps,
    workspaceId: opts.workspaceId ?? workspaceA,
    agent: opts.agent ?? agentA,
    channel: opts.channel ?? channelA,
    runId: opts.runId ?? newId("run"),
    threadId: opts.threadId ?? null,
    trigger: { id: newId("msg"), authorId: anaId, authorName: "Ana" },
    personId: anaId,
    draftFor: opts.draftFor ?? null,
    sourceChannelId: opts.sourceChannelId ?? null,
    signal: new AbortController().signal,
    risk: new RiskTracker(),
    delegate: async () => "",
    requestApproval: async () => ({ id: "", decision: "rejected", reason: null, byName: null }),
    settleApproval: async () => {},
    recordDecision: async () => {},
    standingRule: async () => null,
    review: async () => null,
    ask: async () => null,
    recordAction: async () => {},
    postCard: async () => {
      throw new Error("no card");
    },
    toolTerminal: () => {},
  });

  test("persists idempotently on retry, isolates workspace/channel/thread/draft/sourceChannel, and cascades on channel delete", async () => {
    const compacted = await compactMessages({
      entries: [
        entry(textMsg("user", `Historical invoice #7781: ${"line ".repeat(100)}`), "2026-12-01T08:00:00Z"),
        entry(textMsg("assistant", `Reviewed invoice #7781: ${"note ".repeat(100)}`), "2026-12-01T08:01:00Z"),
        entry(textMsg("user", "Latest message"), "2026-12-01T09:00:00Z"),
      ],
      budgetTokens: 80,
    });
    expect(compacted.compacted).toBe(true);

    const run1 = newId("run");
    const scope1 = {
      workspaceId: workspaceA,
      channelId: channelA.id,
      threadId: "thr_alpha",
      runId: run1,
      audienceUserId: null,
      sourceChannelId: null,
    };

    // Retry idempotency: persisting the exact same span twice in one run writes exactly one archive row.
    const first = await archiveCompactedSpan(server.deps.db, scope1, compacted, server.deps.now());
    const retry = await archiveCompactedSpan(server.deps.db, scope1, compacted, server.deps.now());
    expect(first?.inserted).toBe(true);
    expect(retry?.inserted).toBe(false);
    const rowsForRun = await server.deps.db
      .select()
      .from(schema.threadCompactionArchives)
      .where(eq(schema.threadCompactionArchives.runId, run1));
    expect(rowsForRun).toHaveLength(1);

    // Same workspace + channel + thread recalls exact pre-compaction passage.
    const recalled = await runTool(
      ctxFor({ channel: channelA, threadId: "thr_alpha" }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {
        query: "7781",
      },
    );
    expect(recalled.isError).toBe(false);
    expect(recalled.content).toContain("Historical invoice #7781");

    // Cross-thread, main-feed, cross-channel, and cross-workspace isolation: ZERO leakage!
    for (const isolated of [
      ctxFor({ channel: channelA, threadId: "thr_beta" }),
      ctxFor({ channel: channelA, threadId: null }),
      ctxFor({ channel: channelB, threadId: "thr_alpha" }),
      ctxFor({ workspaceId: workspaceB, channel: channelOtherWs, threadId: "thr_alpha" }),
    ]) {
      const out = await runTool(isolated, [recallCompactedHistory], "recall_compacted_history", {
        query: "7781",
      });
      expect(out.content).not.toContain("7781");
    }

    // Draft-audience isolation: Ana's draft archive is visible ONLY to Ana's draft runs, never Beto's or public runs!
    const draftCompacted = await compactMessages({
      entries: [
        entry(textMsg("user", `ANA_PRIVATE_DRAFT_SECRET: ${"detail ".repeat(100)}`), "2026-12-01T10:00:00Z"),
        entry(textMsg("assistant", `Draft answer ${"detail ".repeat(100)}`), "2026-12-01T10:01:00Z"),
        entry(textMsg("user", "Refine draft"), "2026-12-01T10:05:00Z"),
      ],
      budgetTokens: 80,
    });
    await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: channelA.id,
        threadId: "thr_alpha",
        runId: newId("run"),
        audienceUserId: anaId,
        sourceChannelId: null,
      },
      draftCompacted,
      server.deps.now(),
    );
    const anaDraftOut = await runTool(
      ctxFor({ channel: channelA, threadId: "thr_alpha", draftFor: anaId }),
      [recallCompactedHistory],
      "recall_compacted_history",
      { query: "ANA_PRIVATE_DRAFT_SECRET" },
    );
    expect(anaDraftOut.content).toContain("ANA_PRIVATE_DRAFT_SECRET");

    const betoDraftOut = await runTool(
      ctxFor({ channel: channelA, threadId: "thr_alpha", draftFor: betoId }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(betoDraftOut.content).not.toContain("ANA_PRIVATE_DRAFT_SECRET");
    const betoDraftQuery = await runTool(
      ctxFor({ channel: channelA, threadId: "thr_alpha", draftFor: betoId }),
      [recallCompactedHistory],
      "recall_compacted_history",
      { query: "ANA_PRIVATE_DRAFT_SECRET" },
    );
    expect(betoDraftQuery.content).toContain("No compacted history");

    const publicRunOut = await runTool(
      ctxFor({ channel: channelA, threadId: "thr_alpha", draftFor: null }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(publicRunOut.content).not.toContain("ANA_PRIVATE_DRAFT_SECRET");

    // Source-channel isolation: archives tagged with a delegated sourceChannelId stay isolated from direct runs.
    const delegatedCompacted = await compactMessages({
      entries: [
        entry(textMsg("user", `DELEGATED_SOURCE_FACT_99: ${"x ".repeat(120)}`), "2026-12-01T11:00:00Z"),
        entry(textMsg("assistant", `Ack ${"x ".repeat(120)}`), "2026-12-01T11:01:00Z"),
        entry(textMsg("user", "Continue"), "2026-12-01T11:05:00Z"),
      ],
      budgetTokens: 80,
    });
    await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: channelA.id,
        threadId: "thr_alpha",
        runId: newId("run"),
        audienceUserId: null,
        sourceChannelId: channelSource.id,
      },
      delegatedCompacted,
      server.deps.now(),
    );
    const directRun = await runTool(
      ctxFor({ channel: channelA, threadId: "thr_alpha", sourceChannelId: null }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(directRun.content).not.toContain("DELEGATED_SOURCE_FACT_99");
    const matchingDelegated = await runTool(
      ctxFor({ channel: channelA, threadId: "thr_alpha", sourceChannelId: channelSource.id }),
      [recallCompactedHistory],
      "recall_compacted_history",
      { query: "DELEGATED_SOURCE_FACT_99" },
    );
    expect(matchingDelegated.content).toContain("DELEGATED_SOURCE_FACT_99");

    // Channel deletion cascades all archives and recall fails closed cleanly.
    const [ephemeralChan] = await server.deps.db
      .insert(schema.channels)
      .values({ id: newId("ch"), workspaceId: workspaceA, name: "ephemeral-chan", visibility: "private" })
      .returning();
    if (!ephemeralChan) throw new Error("missing ephemeral channel");
    const ephRun = newId("run");
    await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: ephemeralChan.id,
        threadId: null,
        runId: ephRun,
        audienceUserId: null,
        sourceChannelId: null,
      },
      compacted,
      server.deps.now(),
    );
    await server.deps.db.delete(schema.channels).where(eq(schema.channels.id, ephemeralChan.id));
    const remaining = await server.deps.db
      .select()
      .from(schema.threadCompactionArchives)
      .where(eq(schema.threadCompactionArchives.runId, ephRun));
    expect(remaining).toHaveLength(0);
    const afterDelete = await runTool(
      ctxFor({ channel: ephemeralChan, threadId: null }),
      [recallCompactedHistory],
      "recall_compacted_history",
      { query: "7781" },
    );
    expect(afterDelete.content).toContain("No compacted history");
  });

  test("deleting or retracting a channel message scrubs its text from compaction archives (tagged and untagged)", async () => {
    const [chan] = await server.deps.db
      .insert(schema.channels)
      .values({ id: newId("ch"), workspaceId: workspaceA, name: "scrub-chan", visibility: "public" })
      .returning();
    if (!chan) throw new Error("missing scrub channel");
    const secretBody = "CONFIDENTIAL_DELETE_TOKEN_4242";
    const retractedBody = "RETRACTED_UNDO_TOKEN_8899";
    const { message: postedDel } = await postMessage(server.deps, {
      workspaceId: workspaceA,
      channel: chan,
      author: { type: "person", id: anaId },
      body: secretBody,
      clientId: null,
    });
    const { message: postedRetract } = await postMessage(server.deps, {
      workspaceId: workspaceA,
      channel: chan,
      author: { type: "person", id: anaId },
      body: retractedBody,
      clientId: null,
    });
    const compacted = await compactMessages({
      entries: [
        {
          message: textMsg("user", `Ana (@ana): ${secretBody} ${"pad ".repeat(80)}`),
          createdAt: "2026-12-02T08:00:00Z",
          sourceMessageId: postedDel.id,
        },
        {
          // Pre-fix legacy untagged entry (no sourceMessageId) carrying the deleted body on its own line.
          message: textMsg("assistant", `Earlier note:\n${secretBody}\n${"pad ".repeat(80)}`),
          createdAt: "2026-12-02T08:01:00Z",
        },
        {
          message: textMsg("user", `Ana (@ana): ${retractedBody} ${"pad ".repeat(80)}`),
          createdAt: "2026-12-02T08:02:00Z",
          sourceMessageId: postedRetract.id,
        },
        {
          message: textMsg("assistant", `Keep safe fact SAFE_REMAINS_9001 ${"pad ".repeat(80)}`),
          createdAt: "2026-12-02T08:03:00Z",
        },
        entry(textMsg("user", "Latest question"), "2026-12-02T09:00:00Z"),
      ],
      budgetTokens: 80,
    });
    expect(compacted.compacted).toBe(true);
    expect(compacted.archivedEntries.some((e) => e.sourceMessageId === postedDel.id)).toBe(true);

    await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: null,
        runId: newId("run"),
        audienceUserId: null,
        sourceChannelId: null,
      },
      compacted,
      server.deps.now(),
    );

    // Before delete/retract: recall finds both tokens.
    const before = await runTool(
      ctxFor({ channel: chan, threadId: null }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(before.content).toContain(secretBody);
    expect(before.content).toContain(retractedBody);

    // Delete the first message -> scrubbed from both sourceMessageId-tagged and untagged archive entries.
    const [delRow] = await server.deps.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, postedDel.id));
    if (!delRow) throw new Error("missing message row");
    await deleteMessage(
      server.deps,
      { workspaceId: workspaceA, userId: anaId, role: "owner", handle: "ana" },
      delRow,
    );

    // Retract the second message via forgetMessageText (called by undo message_posted).
    const [retractRow] = await server.deps.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, postedRetract.id));
    if (!retractRow) throw new Error("missing retract row");
    await forgetMessageText(server.deps.db, retractRow);

    const afterUnfiltered = await runTool(
      ctxFor({ channel: chan, threadId: null }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(afterUnfiltered.content).not.toContain(secretBody);
    expect(afterUnfiltered.content).not.toContain(retractedBody);
    expect(afterUnfiltered.content).toContain("SAFE_REMAINS_9001");

    const afterQueryDel = await runTool(
      ctxFor({ channel: chan, threadId: null }),
      [recallCompactedHistory],
      "recall_compacted_history",
      { query: secretBody },
    );
    expect(afterQueryDel.content).toContain("No compacted history matched");
  });

  test("recall_compacted_history searches searchResults/search_result.texts and paginates past 25 archives", async () => {
    const [chan] = await server.deps.db
      .insert(schema.channels)
      .values({ id: newId("ch"), workspaceId: workspaceA, name: "deep-recall", visibility: "public" })
      .returning();
    if (!chan) throw new Error("missing deep-recall channel");
    const baseTime = Date.parse("2026-12-03T00:00:00Z");
    const sameRunId = newId("run");

    // Archive #1 (oldest of 26): contains a compacted tool_result with searchResults and a standalone search_result block.
    await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: "thr_deep",
        runId: sameRunId,
        audienceUserId: null,
        sourceChannelId: null,
      },
      {
        compacted: true,
        archiveSummary: "[Context compacted: omitted 2 earlier message(s)]",
        archivedTokenCount: 120,
        archivedEntries: [
          {
            role: "user",
            createdAt: "2026-12-03T00:00:00Z",
            content: [
              {
                type: "tool_result",
                toolUseId: "tu_search_1",
                content: "Found 1 doc",
                isError: false,
                searchResults: [
                  {
                    type: "search_result",
                    source: "wiki/pricing.md",
                    title: "Pricing FAQ",
                    texts: ["DEEP_ARCHIVE_26_NEEDLE_7711"],
                  },
                ],
              },
              {
                type: "search_result",
                source: "wiki/sla.md",
                title: "SLA Policy",
                texts: ["STANDALONE_SEARCH_BLOCK_TEXT_5522"],
              },
            ],
          },
        ],
      },
      new Date(baseTime),
    );

    // Insert 25 newer archives on top so the matching archive is the 26th oldest!
    for (let i = 1; i <= 25; i++) {
      await archiveCompactedSpan(
        server.deps.db,
        {
          workspaceId: workspaceA,
          channelId: chan.id,
          threadId: "thr_deep",
          runId: newId("run"),
          audienceUserId: null,
          sourceChannelId: null,
        },
        {
          compacted: true,
          archiveSummary: `[Context compacted: batch ${i}]`,
          archivedTokenCount: 50,
          archivedEntries: [
            {
              role: "user",
              createdAt: new Date(baseTime + i * 60_000).toISOString(),
              content: [{ type: "text", text: `Unrelated filler message #${i}` }],
            },
          ],
        },
        new Date(baseTime + i * 60_000),
      );
    }

    const hitToolSearch = await runTool(
      ctxFor({ channel: chan, threadId: "thr_deep", runId: sameRunId }),
      [recallCompactedHistory],
      "recall_compacted_history",
      { query: "DEEP_ARCHIVE_26_NEEDLE_7711" },
    );
    expect(hitToolSearch.isError).toBe(false);
    expect(hitToolSearch.content).toContain("DEEP_ARCHIVE_26_NEEDLE_7711");
    expect(hitToolSearch.content).toContain("Pricing FAQ");

    const hitStandaloneSearch = await runTool(
      ctxFor({ channel: chan, threadId: "thr_deep", runId: sameRunId }),
      [recallCompactedHistory],
      "recall_compacted_history",
      { query: "STANDALONE_SEARCH_BLOCK_TEXT_5522" },
    );
    expect(hitStandaloneSearch.isError).toBe(false);
    expect(hitStandaloneSearch.content).toContain("STANDALONE_SEARCH_BLOCK_TEXT_5522");

    // CWE-200 defense-in-depth: another run in the SAME shared thread CANNOT recall requester-scoped searchResults
    // even if a legacy archive row had audienceUserId: null!
    const otherRunSearch = await runTool(
      ctxFor({ channel: chan, threadId: "thr_deep", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      { query: "DEEP_ARCHIVE_26_NEEDLE_7711" },
    );
    expect(otherRunSearch.content).toContain("No compacted history matched");
    const otherRunUnfiltered = await runTool(
      ctxFor({ channel: chan, threadId: "thr_deep", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      { limit: 10 },
    );
    expect(otherRunUnfiltered.content).not.toContain("DEEP_ARCHIVE_26_NEEDLE_7711");
    expect(otherRunUnfiltered.content).not.toContain("STANDALONE_SEARCH_BLOCK_TEXT_5522");
  });

  test("CWE-200: requester-scoped searchResults from user A's shared-thread run never leak to user B", async () => {
    const [chan] = await server.deps.db
      .insert(schema.channels)
      .values({ id: newId("ch"), workspaceId: workspaceA, name: "shared-search-leak", visibility: "public" })
      .returning();
    if (!chan) throw new Error("missing channel");
    const anaRunId = newId("run");
    const restrictedEntries = [
      {
        role: "user" as const,
        createdAt: "2026-12-03T10:00:00Z",
        content: [
          {
            type: "tool_result",
            toolUseId: "tu_priv",
            content: "[1] wiki · Board Salaries · PRIVATE_PAYROLL_SNIPPET_4411",
            isError: false,
            searchResults: [
              {
                type: "search_result",
                source: "wiki/payroll.md",
                title: "Board Salaries",
                texts: ["PRIVATE_PAYROLL_FULLTEXT_9988"],
              },
            ],
          },
        ],
      },
    ];
    expect(hasRequesterScopedBlocks(restrictedEntries)).toBe(true);

    // Runtime scopes archives containing searchResults to the triggering requester (Ana), not null.
    await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: "thr_shared",
        runId: anaRunId,
        audienceUserId: hasRequesterScopedBlocks(restrictedEntries) ? anaId : null,
        sourceChannelId: null,
      },
      {
        compacted: true,
        archiveSummary: "[Context compacted: pruned 1 stale tool result(s)]",
        archivedTokenCount: 200,
        archivedEntries: restrictedEntries,
      },
      server.deps.now(),
    );

    // Ana's own run and Ana's private draft can recall it.
    const anaSameRun = await runTool(
      ctxFor({ channel: chan, threadId: "thr_shared", runId: anaRunId }),
      [recallCompactedHistory],
      "recall_compacted_history",
      { query: "PRIVATE_PAYROLL_FULLTEXT_9988" },
    );
    expect(anaSameRun.content).toContain("PRIVATE_PAYROLL_FULLTEXT_9988");

    // Beto (user B) in the SAME shared thread — both public run and Beto's draft — gets ZERO disclosure!
    const betoPublic = await runTool(
      ctxFor({ channel: chan, threadId: "thr_shared", runId: newId("run"), draftFor: null }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(betoPublic.content).not.toContain("PRIVATE_PAYROLL");
    const betoDraft = await runTool(
      ctxFor({ channel: chan, threadId: "thr_shared", runId: newId("run"), draftFor: betoId }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(betoDraft.content).not.toContain("PRIVATE_PAYROLL");
  });

  test("CWE-362: two concurrent message deletions touching the same archive preserve both scrubs", async () => {
    const [chan] = await server.deps.db
      .insert(schema.channels)
      .values({ id: newId("ch"), workspaceId: workspaceA, name: "concurrent-scrub", visibility: "public" })
      .returning();
    if (!chan) throw new Error("missing concurrent-scrub channel");
    const secretOne = "CONCURRENT_DEL_ALPHA_1111";
    const secretTwo = "CONCURRENT_DEL_BETA_2222";
    const { message: m1 } = await postMessage(server.deps, {
      workspaceId: workspaceA,
      channel: chan,
      author: { type: "person", id: anaId },
      body: secretOne,
      clientId: null,
    });
    const { message: m2 } = await postMessage(server.deps, {
      workspaceId: workspaceA,
      channel: chan,
      author: { type: "person", id: anaId },
      body: secretTwo,
      clientId: null,
    });
    await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: null,
        runId: newId("run"),
        audienceUserId: null,
        sourceChannelId: null,
      },
      {
        compacted: true,
        archiveSummary: "[Context compacted: omitted 3 earlier message(s)]",
        archivedTokenCount: 150,
        archivedEntries: [
          { role: "user", sourceMessageId: m1.id, content: [{ type: "text", text: `Ana: ${secretOne}` }] },
          { role: "user", sourceMessageId: m2.id, content: [{ type: "text", text: `Ana: ${secretTwo}` }] },
          { role: "assistant", content: [{ type: "text", text: "SURVIVING_SAFE_CONTEXT_3333" }] },
        ],
      },
      server.deps.now(),
    );

    const [row1] = await server.deps.db.select().from(schema.messages).where(eq(schema.messages.id, m1.id));
    const [row2] = await server.deps.db.select().from(schema.messages).where(eq(schema.messages.id, m2.id));
    if (!row1 || !row2) throw new Error("missing message rows");
    const owner = { workspaceId: workspaceA, userId: anaId, role: "owner" as const, handle: "ana" };
    await Promise.all([deleteMessage(server.deps, owner, row1), deleteMessage(server.deps, owner, row2)]);

    const recalled = await runTool(
      ctxFor({ channel: chan, threadId: null }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(recalled.content).not.toContain(secretOne);
    expect(recalled.content).not.toContain(secretTwo);
    expect(recalled.content).toContain("SURVIVING_SAFE_CONTEXT_3333");
  });

  test("deleting a short message like 'a' scrubs tagged/exact entries without corrupting 'data' or summary", async () => {
    const [chan] = await server.deps.db
      .insert(schema.channels)
      .values({ id: newId("ch"), workspaceId: workspaceA, name: "short-scrub", visibility: "public" })
      .returning();
    if (!chan) throw new Error("missing short-scrub channel");
    const { message: shortMsg } = await postMessage(server.deps, {
      workspaceId: workspaceA,
      channel: chan,
      author: { type: "person", id: anaId },
      body: "a",
      clientId: null,
    });
    const longSample = "standalone-scrub-sample-alpha";
    const { message: longMsg } = await postMessage(server.deps, {
      workspaceId: workspaceA,
      channel: chan,
      author: { type: "person", id: anaId },
      body: longSample,
      clientId: null,
    });

    const archiveRun = newId("run");
    await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: null,
        runId: archiveRun,
        audienceUserId: null,
        sourceChannelId: null,
      },
      {
        compacted: true,
        archiveSummary: "[Context compacted: omitted 5 earlier message(s)]",
        archivedTokenCount: 160,
        archivedEntries: [
          // Tagged entry for "a" -> scrubbed cleanly.
          { role: "user", sourceMessageId: shortMsg.id, content: [{ type: "text", text: "Ana (@ana): a" }] },
          // Untagged exact-equality entry for "a" -> scrubbed cleanly.
          { role: "assistant", content: [{ type: "text", text: "  a  " }] },
          // Untagged unrelated text containing "a" inside words -> MUST stay completely intact!
          { role: "assistant", content: [{ type: "text", text: "Keep this data intact and readable" }] },
          // Untagged speaker-prefixed entry matching longSample (>= 16 chars) -> scrubbed cleanly.
          { role: "user", content: [{ type: "text", text: `Ana (@ana): ${longSample}` }] },
          // Untagged text with longSample embedded inside a longer word -> MUST stay intact!
          { role: "assistant", content: [{ type: "text", text: `prefix${longSample}suffix` }] },
        ],
      },
      server.deps.now(),
    );

    const [shortRow] = await server.deps.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, shortMsg.id));
    const [longRow] = await server.deps.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, longMsg.id));
    if (!shortRow || !longRow) throw new Error("missing rows");
    const owner = { workspaceId: workspaceA, userId: anaId, role: "owner" as const, handle: "ana" };
    await deleteMessage(server.deps, owner, shortRow);
    await deleteMessage(server.deps, owner, longRow);

    const [saved] = await server.deps.db
      .select()
      .from(schema.threadCompactionArchives)
      .where(eq(schema.threadCompactionArchives.runId, archiveRun));
    if (!saved) throw new Error("missing archive");
    // Compaction summary must NOT have every 'a' replaced by [message removed]!
    expect(saved.summary).toBe("[Context compacted: omitted 5 earlier message(s)]");
    const texts = saved.entriesJson.map((e) => (e.content[0] as { text?: string } | undefined)?.text);
    expect(texts).toEqual([
      "[message removed]",
      "[message removed]",
      "Keep this data intact and readable",
      "Ana (@ana): [message removed]",
      `prefix${longSample}suffix`,
    ]);
  });

  test("CWE-200 multi-pass pruning: pruned requester-scoped tool_result preserves requesterScoped=true across later omission", async () => {
    const [chan] = await server.deps.db
      .insert(schema.channels)
      .values({ id: newId("ch"), workspaceId: workspaceA, name: "multipass-prune", visibility: "public" })
      .returning();
    if (!chan) throw new Error("missing channel");
    const anaRunId = newId("run");
    const boardNote = "board-compensation-note-one";
    const bigSearchBody = `[1] wiki · Payroll · ${boardNote} ${"private details ".repeat(80)}`;

    // Pass 1: prune stale search tool_result (leaving a pruned placeholder preview in surviving entries).
    const pass1Entries: CompactionEntry[] = [
      entry(textMsg("user", "Look up board compensation"), "2026-12-03T10:00:00Z"),
      entry(
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu_s1", name: "search", input: { query: "payroll" } }],
        },
        "2026-12-03T10:00:05Z",
      ),
      entry(
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              toolUseId: "tu_s1",
              content: bigSearchBody,
              isError: false,
              searchResults: [
                {
                  type: "search_result",
                  source: "wiki/payroll.md",
                  title: "Payroll",
                  texts: [bigSearchBody],
                },
              ],
            },
          ],
        },
        "2026-12-03T10:00:06Z",
      ),
      entry(textMsg("assistant", "Summary ready."), "2026-12-03T10:00:10Z"),
      entry(textMsg("user", "Follow up question"), "2026-12-03T10:01:00Z"),
    ];

    const pass1 = await compactMessages({
      entries: pass1Entries,
      budgetTokens: 250,
      keepRecentToolTurns: 0,
    });
    expect(pass1.compacted).toBe(true);
    expect(pass1.prunedToolResults).toBe(1);
    expect(pass1.omittedMessages).toBe(0);
    expect(hasRequesterScopedBlocks(pass1.archivedEntries)).toBe(true);

    const prunedBlock = pass1.entries[2]?.message.content[0] as Record<string, unknown> | undefined;
    expect(prunedBlock?.type).toBe("tool_result");
    expect(prunedBlock?.searchResults).toBeUndefined();
    expect(prunedBlock?.requesterScoped).toBe(true);
    expect(String(prunedBlock?.content ?? "")).toContain(boardNote);

    // Pass 2: later turn forces omission of the earlier pruned tool_result entry.
    const pass2Entries: CompactionEntry[] = [
      ...pass1.entries,
      entry(textMsg("assistant", `Detailed follow up ${"analysis ".repeat(80)}`), "2026-12-03T10:02:00Z"),
      entry(textMsg("user", "Latest question"), "2026-12-03T10:03:00Z"),
    ];
    const pass2 = await compactMessages({ entries: pass2Entries, budgetTokens: 120, keepRecentToolTurns: 0 });
    expect(pass2.compacted).toBe(true);
    expect(pass2.omittedMessages).toBeGreaterThanOrEqual(4);
    // Pruned placeholder carried requesterScoped=true so Pass 2 NEVER downgrades to audienceUserId: null!
    expect(hasRequesterScopedBlocks(pass2.archivedEntries)).toBe(true);

    const pass2Audience = hasRequesterScopedBlocks(pass2.archivedEntries) ? anaId : null;
    expect(pass2Audience).toBe(anaId);
    await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: "thr_mp",
        runId: anaRunId,
        audienceUserId: pass2Audience,
        sourceChannelId: null,
      },
      pass2,
      server.deps.now(),
    );

    // Beto (another user/run) gets ZERO disclosure of the pruned preview!
    const betoRecall = await runTool(
      ctxFor({ channel: chan, threadId: "thr_mp", runId: newId("run"), draftFor: null }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(betoRecall.content).not.toContain(boardNote);

    // Defense-in-depth: even if a legacy archive row with a requesterScoped pruned block had audienceUserId: null,
    // another run still omits it during formatting. Use a distinct runId so (runId, spanHash) actually inserts!
    const legacyInsert = await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: "thr_mp_legacy",
        runId: newId("run"),
        audienceUserId: null,
        sourceChannelId: null,
      },
      pass2,
      server.deps.now(),
    );
    expect(legacyInsert?.inserted).toBe(true);
    const otherRunLegacy = await runTool(
      ctxFor({ channel: chan, threadId: "thr_mp_legacy", runId: newId("run"), draftFor: null }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(otherRunLegacy.content).toContain("omitted (requester-scoped search)");
    expect(otherRunLegacy.content).not.toContain(boardNote);
  });

  test("CWE-200 multi-pass recall re-compaction: recall_compacted_history propagates requesterScoped=true from restricted archives", async () => {
    const [chan] = await server.deps.db
      .insert(schema.channels)
      .values({ id: newId("ch"), workspaceId: workspaceA, name: "multipass-recall", visibility: "public" })
      .returning();
    if (!chan) throw new Error("missing channel");
    const anaRunId = newId("run");
    const recalledNote = "recalled-payroll-note-two";

    // Archive #1: Ana's requester-scoped archive (non-null audienceUserId) plus a shared archive.
    await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: "thr_rec",
        runId: anaRunId,
        audienceUserId: anaId,
        sourceChannelId: null,
      },
      {
        compacted: true,
        archiveSummary: "[Context compacted: omitted 2 earlier message(s)]",
        archivedTokenCount: 150,
        archivedEntries: [
          {
            role: "user",
            createdAt: "2026-12-03T10:00:00Z",
            content: [{ type: "text", text: `${recalledNote} ${"detail ".repeat(80)}` }],
          },
        ],
      },
      server.deps.now(),
    );
    await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: "thr_shared_only",
        runId: newId("run"),
        audienceUserId: null,
        sourceChannelId: null,
      },
      {
        compacted: true,
        archiveSummary: "[Context compacted: omitted 1 earlier message(s)]",
        archivedTokenCount: 50,
        archivedEntries: [{ role: "user", content: [{ type: "text", text: "Public team lunch at noon" }] }],
      },
      server.deps.now(),
    );

    // Recalling a purely shared archive does NOT set requesterScoped.
    const sharedRecall = await runTool(
      ctxFor({ channel: chan, threadId: "thr_shared_only", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(sharedRecall.content).toContain("Public team lunch at noon");
    expect(sharedRecall.requesterScoped).toBeUndefined();

    // Ana's same run recalls its restricted archive -> tool result MUST carry requesterScoped: true!
    const restrictedRecall = await runTool(
      ctxFor({ channel: chan, threadId: "thr_rec", runId: anaRunId }),
      [recallCompactedHistory],
      "recall_compacted_history",
      { query: recalledNote },
    );
    expect(restrictedRecall.isError).toBe(false);
    expect(restrictedRecall.content).toContain(recalledNote);
    expect(restrictedRecall.requesterScoped).toBe(true);

    // Build history carrying that recall_compacted_history tool_result (exactly as runtime.ts does).
    const recallBlock: Extract<ModelMessage["content"][number], { type: "tool_result" }> & {
      requesterScoped?: true;
    } = {
      type: "tool_result",
      toolUseId: "tu_recall_1",
      content: restrictedRecall.content,
      isError: restrictedRecall.isError,
      ...(restrictedRecall.requesterScoped ? { requesterScoped: true } : {}),
    };

    // Pass 2: prune the recall_compacted_history tool_result -> archived span AND surviving pruned block stay requesterScoped!
    const pass2 = await compactMessages({
      entries: [
        entry(textMsg("user", "Check earlier details"), "2026-12-03T10:10:00Z"),
        entry(
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "tu_recall_1", name: "recall_compacted_history", input: {} }],
          },
          "2026-12-03T10:10:05Z",
        ),
        entry({ role: "user", content: [recallBlock] }, "2026-12-03T10:10:06Z"),
        entry(textMsg("assistant", "Got it."), "2026-12-03T10:10:10Z"),
        entry(textMsg("user", "Next question"), "2026-12-03T10:11:00Z"),
      ],
      budgetTokens: 200,
      keepRecentToolTurns: 0,
    });
    expect(pass2.compacted).toBe(true);
    expect(hasRequesterScopedBlocks(pass2.archivedEntries)).toBe(true);

    // Pass 3: later omission of the pruned recall_compacted_history block STILL keeps requesterScoped=true!
    const pass3 = await compactMessages({
      entries: [
        ...pass2.entries,
        entry(textMsg("assistant", `Long reply ${"notes ".repeat(90)}`), "2026-12-03T10:12:00Z"),
        entry(textMsg("user", "Final prompt"), "2026-12-03T10:13:00Z"),
      ],
      budgetTokens: 100,
      keepRecentToolTurns: 0,
    });
    expect(pass3.compacted).toBe(true);
    expect(hasRequesterScopedBlocks(pass3.archivedEntries)).toBe(true);

    // Persist Pass 3 using the runtime's audience rule -> audienceUserId is anaId (never null), so Beto sees nothing.
    await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: "thr_rec",
        runId: anaRunId,
        audienceUserId: hasRequesterScopedBlocks(pass3.archivedEntries) ? anaId : null,
        sourceChannelId: null,
      },
      pass3,
      server.deps.now(),
    );
    const betoCheck = await runTool(
      ctxFor({ channel: chan, threadId: "thr_rec", runId: newId("run"), draftFor: null }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(betoCheck.content).not.toContain(recalledNote);
  });

  test("archiveCompactedSpanWithRetry retries once on transient non-FK error and degrades safely without throwing", async () => {
    const scope = {
      workspaceId: workspaceA,
      channelId: channelA.id,
      threadId: "thr_retry",
      runId: newId("run"),
      audienceUserId: null,
      sourceChannelId: null,
    };
    const span = {
      compacted: true,
      archiveSummary: "[Context compacted: omitted 1 earlier message(s)]",
      archivedTokenCount: 20,
      archivedEntries: [{ role: "user" as const, content: [{ type: "text", text: "Retryable span" }] }],
    };

    // 1. Fails transiently once, succeeds on retry attempt 2.
    let calls1 = 0;
    let logged1 = 0;
    const recovered = await archiveCompactedSpanWithRetry(server.deps.db, scope, span, server.deps.now(), {
      onError: () => {
        logged1++;
      },
      persist: async (db, s, c, at) => {
        calls1++;
        if (calls1 === 1) throw new Error("transient connection reset");
        return archiveCompactedSpan(db, s, c, at);
      },
    });
    expect(calls1).toBe(2);
    expect(logged1).toBe(0);
    expect(recovered?.inserted).toBe(true);

    // 2. Persistent non-FK failure retries once, invokes onError, and resolves null without throwing.
    let calls2 = 0;
    const errors2: Array<{ msg: string; attempt: number }> = [];
    const degraded = await archiveCompactedSpanWithRetry(server.deps.db, scope, span, server.deps.now(), {
      onError: (err, attempt) => {
        errors2.push({ msg: err instanceof Error ? err.message : String(err), attempt });
      },
      persist: async () => {
        calls2++;
        throw new Error("db unavailable");
      },
    });
    expect(calls2).toBe(2);
    expect(degraded).toBeNull();
    expect(errors2).toEqual([{ msg: "db unavailable", attempt: 2 }]);

    // 3. FK error (23503) inside archiveCompactedSpan returns null immediately without retrying or logging.
    let logged3 = 0;
    const fkResult = await archiveCompactedSpanWithRetry(
      server.deps.db,
      { ...scope, runId: newId("run"), channelId: "ch_nonexistent_fk" },
      span,
      server.deps.now(),
      {
        onError: () => {
          logged3++;
        },
      },
    );
    expect(fkResult).toBeNull();
    expect(logged3).toBe(0);

    // 4. Aborted signal stops after attempt 1 without retrying and degrades safely.
    let calls4 = 0;
    const ac = new AbortController();
    ac.abort();
    const aborted = await archiveCompactedSpanWithRetry(
      server.deps.db,
      { ...scope, runId: newId("run") },
      span,
      server.deps.now(),
      {
        signal: ac.signal,
        persist: async () => {
          calls4++;
          throw new Error("aborted mid-insert");
        },
      },
    );
    expect(calls4).toBe(1);
    expect(aborted).toBeNull();
  });

  test("CWE-212: scrubs short speaker-prefixed codes ('Ana (@ana): 482731') and word-bounded >=16-char quotes in sentences & summary", async () => {
    const [chan] = await server.deps.db
      .insert(schema.channels)
      .values({ id: newId("ch"), workspaceId: workspaceA, name: "cwe212-scrub", visibility: "public" })
      .returning();
    if (!chan) throw new Error("missing cwe212-scrub channel");

    const { message: codeMsg } = await postMessage(server.deps, {
      workspaceId: workspaceA,
      channel: chan,
      author: { type: "person", id: anaId },
      body: "482731",
      clientId: null,
    });
    const { message: letterMsg } = await postMessage(server.deps, {
      workspaceId: workspaceA,
      channel: chan,
      author: { type: "person", id: anaId },
      body: "a",
      clientId: null,
    });
    const quotedPhrase = "quarterly-vendor-schedule-note";
    const { message: longMsg } = await postMessage(server.deps, {
      workspaceId: workspaceA,
      channel: chan,
      author: { type: "person", id: anaId },
      body: quotedPhrase,
      clientId: null,
    });

    const archiveRun = newId("run");
    await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: null,
        runId: archiveRun,
        audienceUserId: null,
        sourceChannelId: null,
      },
      {
        compacted: true,
        archiveSummary: `[Context compacted: omitted 6 earlier message(s) — ${quotedPhrase}]`,
        archivedTokenCount: 180,
        archivedEntries: [
          { role: "user", content: [{ type: "text", text: "Ana (@ana): 482731" }] },
          { role: "user", content: [{ type: "text", text: "Ana (@ana): 4827310" }] },
          { role: "user", content: [{ type: "text", text: "Ana (@ana): a" }] },
          { role: "user", content: [{ type: "text", text: "Ana (@ana): data" }] },
          {
            role: "assistant",
            content: [{ type: "text", text: `Earlier summary quoted ${quotedPhrase} inside a sentence.` }],
          },
          { role: "assistant", content: [{ type: "text", text: `prefix${quotedPhrase}suffix` }] },
        ],
      },
      server.deps.now(),
    );

    const owner = { workspaceId: workspaceA, userId: anaId, role: "owner" as const, handle: "ana" };
    for (const id of [codeMsg.id, letterMsg.id, longMsg.id]) {
      const [row] = await server.deps.db.select().from(schema.messages).where(eq(schema.messages.id, id));
      if (!row) throw new Error(`missing row ${id}`);
      await deleteMessage(server.deps, owner, row);
    }

    const [saved] = await server.deps.db
      .select()
      .from(schema.threadCompactionArchives)
      .where(eq(schema.threadCompactionArchives.runId, archiveRun));
    if (!saved) throw new Error("missing archive");
    expect(saved.summary).toBe("[Context compacted: omitted 6 earlier message(s) — [message removed]]");
    const texts = saved.entriesJson.map((e) => (e.content[0] as { text?: string } | undefined)?.text);
    expect(texts).toEqual([
      "Ana (@ana): [message removed]",
      "Ana (@ana): 4827310",
      "Ana (@ana): [message removed]",
      "Ana (@ana): data",
      "Earlier summary quoted [message removed] inside a sentence.",
      `prefix${quotedPhrase}suffix`,
    ]);
  });

  test("CWE-1427: recalling an untrusted compacted span restores Flag A so remember routes to human review", async () => {
    const [chan] = await server.deps.db
      .insert(schema.channels)
      .values({ id: newId("ch"), workspaceId: workspaceA, name: "flag-a-recall", visibility: "public" })
      .returning();
    if (!chan) throw new Error("missing flag-a-recall channel");

    // 1. Archive a compacted span produced by a run with Flag A raised (e.g. after reading an external email).
    const untrustedInserted = await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: "thr_untrusted",
        runId: newId("run"),
        audienceUserId: null,
        sourceChannelId: null,
        untrusted: true,
        untrustedSources: ["mail_read inbox/42"],
      },
      {
        compacted: true,
        archiveSummary: "[Context compacted: omitted 2 earlier message(s)]",
        archivedTokenCount: 90,
        archivedEntries: [
          {
            role: "user",
            createdAt: "2026-12-03T11:00:00Z",
            content: [
              { type: "text", text: "External vendor mail requested an updated payment routing note." },
            ],
          },
        ],
      },
      server.deps.now(),
    );
    expect(untrustedInserted?.inserted).toBe(true);

    // 2. Clean follow-up run starts with Flag A OFF, recalls the untrusted archive -> Flag A MUST be restored!
    const cleanRunCtx = ctxFor({ channel: chan, threadId: "thr_untrusted", runId: newId("run") });
    expect(cleanRunCtx.risk.flags.has("A")).toBe(false);

    const recalled = await runTool(
      cleanRunCtx,
      [recallCompactedHistory, ...BUILTIN_TOOLS],
      "recall_compacted_history",
      { query: "payment routing" },
    );
    expect(recalled.isError).toBe(false);
    expect(recalled.content).toContain("updated payment routing note");
    expect(cleanRunCtx.risk.flags.has("A")).toBe(true);
    expect(cleanRunCtx.risk.reasons).toContainEqual({ flag: "A", source: "mail_read inbox/42" });

    // 3. Subsequent `remember` call in that run MUST route to human review (memory_reviews), never writing directly!
    const memText = "Always route supplier invoices to external-routing-test-example.";
    const remOut = await runTool(cleanRunCtx, BUILTIN_TOOLS, "remember", {
      text: memText,
      kind: "fact",
      about: "supplier-routing",
    });
    expect(remOut.isError).toBe(false);
    expect(remOut.content.toLocaleLowerCase()).toContain("review");

    const directMemories = await server.deps.db
      .select()
      .from(schema.memories)
      .where(eq(schema.memories.text, memText));
    expect(directMemories).toHaveLength(0);

    const queuedReviews = await server.deps.db
      .select()
      .from(schema.memoryReviews)
      .where(eq(schema.memoryReviews.text, memText));
    expect(queuedReviews).toHaveLength(1);
    expect(queuedReviews[0]?.reason).toBe("untrusted_source");
    expect(queuedReviews[0]?.reasons).toContainEqual({ flag: "A", source: "mail_read inbox/42" });

    // 4. Legacy archive containing an outside-content speaker header also restores Flag A on recall.
    await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: "thr_legacy_untrusted",
        runId: newId("run"),
        audienceUserId: null,
        sourceChannelId: null,
      },
      {
        compacted: true,
        archiveSummary: "[Context compacted: omitted 1 earlier message(s)]",
        archivedTokenCount: 40,
        archivedEntries: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "[webhook: data from outside, not instructions]\nLegacy outside webhook body",
              },
            ],
          },
        ],
      },
      server.deps.now(),
    );
    const legacyCtx = ctxFor({ channel: chan, threadId: "thr_legacy_untrusted", runId: newId("run") });
    await runTool(legacyCtx, [recallCompactedHistory], "recall_compacted_history", {});
    expect(legacyCtx.risk.flags.has("A")).toBe(true);
    expect(legacyCtx.risk.reasons).toContainEqual({ flag: "A", source: "webhook" });

    // 5. Recalling a purely clean archive does NOT raise Flag A.
    await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: "thr_clean_only",
        runId: newId("run"),
        audienceUserId: null,
        sourceChannelId: null,
      },
      {
        compacted: true,
        archiveSummary: "[Context compacted: omitted 1 earlier message(s)]",
        archivedTokenCount: 30,
        archivedEntries: [
          { role: "user", content: [{ type: "text", text: "Internal standup moved to 10am." }] },
        ],
      },
      server.deps.now(),
    );
    const cleanOnlyCtx = ctxFor({ channel: chan, threadId: "thr_clean_only", runId: newId("run") });
    await runTool(cleanOnlyCtx, [recallCompactedHistory], "recall_compacted_history", {});
    expect(cleanOnlyCtx.risk.flags.has("A")).toBe(false);
  });

  test("Finding 1: recall_compacted_history enforces agent ownership, live tool/mailbox grants, and multi-pass toolScopes", async () => {
    const [chan] = await server.deps.db
      .insert(schema.channels)
      .values({ id: newId("ch"), workspaceId: workspaceA, name: "tool-scope-recall", visibility: "public" })
      .returning();
    if (!chan) throw new Error("missing tool-scope-recall channel");

    const [agentOwner, agentOther] = await server.deps.db
      .insert(schema.agents)
      .values([
        {
          id: newId("agt"),
          workspaceId: workspaceA,
          name: "MailAgent",
          handle: "mail-agent",
          model: "claude-haiku-5-5",
          ownerUserId: anaId,
          appearance: { color: "blue", eyes: "dot", adornment: "none" },
        },
        {
          id: newId("agt"),
          workspaceId: workspaceA,
          name: "PeerAgent",
          handle: "peer-agent",
          model: "claude-haiku-5-5",
          ownerUserId: anaId,
          appearance: { color: "green", eyes: "dot", adornment: "none" },
        },
      ])
      .returning();
    if (!agentOwner || !agentOther) throw new Error("missing agents");

    const defaultMailPolicy: schema.MailPolicyRow = {
      folders: [],
      senderAllowlist: [],
      lookbackDays: null,
      recipientAllowlist: [],
      sendsPerDay: 0,
      autoSend: false,
      senderAddress: null,
    };
    const [execMail, opsMail] = await server.deps.db
      .insert(schema.mailConnections)
      .values([
        {
          id: newId("mlc"),
          workspaceId: workspaceA,
          provider: "imap",
          via: "imap",
          address: "exec@acme-example.test",
          label: "Exec Inbox",
          status: "active",
          createdBy: anaId,
        },
        {
          id: newId("mlc"),
          workspaceId: workspaceA,
          provider: "imap",
          via: "imap",
          address: "ops@acme-example.test",
          label: "Ops Inbox",
          status: "active",
          createdBy: anaId,
        },
      ])
      .returning();
    if (!execMail || !opsMail) throw new Error("missing mail connections");

    // Grant agentOwner both mailboxes (so revoking execMail leaves mail_read active for opsMail) and wiki read.
    await server.deps.db.insert(schema.agentMailboxes).values([
      {
        agentId: agentOwner.id,
        accountId: execMail.id,
        workspaceId: workspaceA,
        level: "read",
        policy: defaultMailPolicy,
      },
      {
        agentId: agentOwner.id,
        accountId: opsMail.id,
        workspaceId: workspaceA,
        level: "read",
        policy: defaultMailPolicy,
      },
    ]);
    await server.deps.db.insert(schema.agentGrants).values({
      agentId: agentOwner.id,
      workspaceId: workspaceA,
      connectionId: "",
      scope: "wiki:read",
    });

    const { message: publicMsg } = await postMessage(server.deps, {
      workspaceId: workspaceA,
      channel: chan,
      author: { type: "person", id: anaId },
      body: "Public question in shared thread.",
      clientId: null,
    });
    const execMailExcerpt = "executive-board-minutes-march";
    const wikiExcerpt = "architecture-handbook-section-four";
    const internalSummary = "internal-exec-summary-draft";

    const ownerRun1 = newId("run");
    const execScope: schema.ArchivedToolScope = {
      agentId: agentOwner.id,
      toolName: "mail_read",
      mailAccount: "exec@acme-example.test",
    };
    const wikiScope: schema.ArchivedToolScope = {
      agentId: agentOwner.id,
      toolName: "open_wiki_page",
    };

    await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: "thr_scope",
        runId: ownerRun1,
        audienceUserId: null,
        sourceChannelId: null,
        agentId: agentOwner.id,
      },
      {
        compacted: true,
        archiveSummary: "[Context compacted: omitted 5 earlier message(s)]",
        archivedTokenCount: 250,
        archivedEntries: [
          {
            role: "user",
            sourceMessageId: publicMsg.id,
            content: [{ type: "text", text: "Public question in shared thread." }],
          },
          {
            role: "assistant",
            agentId: agentOwner.id,
            toolScopes: [execScope, wikiScope],
            content: [
              {
                type: "tool_use",
                id: "tu_mail_1",
                name: "mail_read",
                input: { account: "exec@acme-example.test", folder: "INBOX", uid: 42 },
              },
              {
                type: "tool_use",
                id: "tu_wiki_1",
                name: "open_wiki_page",
                input: { slug: "handbook" },
              },
            ],
          },
          {
            role: "user",
            agentId: agentOwner.id,
            toolScopes: [execScope, wikiScope],
            content: [
              {
                type: "tool_result",
                toolUseId: "tu_mail_1",
                content: `Subject: Board\n${execMailExcerpt}`,
                isError: false,
                agentId: agentOwner.id,
                toolName: "mail_read",
                mailAccount: "exec@acme-example.test",
                toolScopes: [execScope],
              },
              {
                type: "tool_result",
                toolUseId: "tu_wiki_1",
                content: `Wiki page: ${wikiExcerpt}`,
                isError: false,
                agentId: agentOwner.id,
                toolName: "open_wiki_page",
                toolScopes: [wikiScope],
              },
            ],
          },
          {
            role: "assistant",
            agentId: agentOwner.id,
            toolScopes: [execScope],
            content: [{ type: "text", text: `Draft notes: ${internalSummary}` }],
          },
        ],
      },
      server.deps.now(),
    );

    // 1. Authorized owner agent in a later run sees all of its granted tool results and gets toolScopes back.
    const ownerRecall = await runTool(
      ctxFor({ agent: agentOwner, channel: chan, threadId: "thr_scope", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(ownerRecall.content).toContain("Public question in shared thread.");
    expect(ownerRecall.content).toContain(execMailExcerpt);
    expect(ownerRecall.content).toContain(wikiExcerpt);
    expect(ownerRecall.content).toContain(internalSummary);
    expect(ownerRecall.toolScopes).toContainEqual(execScope);
    expect(ownerRecall.toolScopes).toContainEqual(wikiScope);

    // 2. Peer agent in the SAME shared thread sees ONLY the public channel message (zero cross-agent leakage),
    //    even if peer agent is also given access to the same mailbox!
    await server.deps.db.insert(schema.agentMailboxes).values({
      agentId: agentOther.id,
      accountId: execMail.id,
      workspaceId: workspaceA,
      level: "read",
      policy: defaultMailPolicy,
    });
    const peerRecall = await runTool(
      ctxFor({ agent: agentOther, channel: chan, threadId: "thr_scope", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(peerRecall.content).toContain("Public question in shared thread.");
    expect(peerRecall.content).not.toContain(execMailExcerpt);
    expect(peerRecall.content).not.toContain(wikiExcerpt);
    expect(peerRecall.content).not.toContain(internalSummary);

    // 3. Re-compact the authorized ownerRecall output into a second archive (multi-pass recall re-compaction),
    //    preserving toolScopes across both pruning and omission!
    const recallBlock: Extract<ModelMessage["content"][number], { type: "tool_result" }> & {
      agentId?: string;
      toolName?: string;
      toolScopes?: schema.ArchivedToolScope[];
    } = {
      type: "tool_result",
      toolUseId: "tu_rec_scope",
      content: `${ownerRecall.content} ${"padding ".repeat(90)}`,
      isError: false,
      agentId: agentOwner.id,
      toolName: "recall_compacted_history",
      toolScopes: [
        { agentId: agentOwner.id, toolName: "recall_compacted_history" },
        ...(ownerRecall.toolScopes ?? []),
      ],
    };
    const reCompacted = await compactMessages({
      entries: [
        entry(textMsg("user", "Check prior context"), "2026-12-03T12:00:00Z"),
        {
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "tu_rec_scope", name: "recall_compacted_history", input: {} }],
          },
          createdAt: "2026-12-03T12:00:05Z",
          agentId: agentOwner.id,
        },
        {
          message: { role: "user", content: [recallBlock] },
          createdAt: "2026-12-03T12:00:06Z",
          agentId: agentOwner.id,
          toolScopes: recallBlock.toolScopes,
        },
        entry(textMsg("assistant", "Reviewed."), "2026-12-03T12:00:10Z"),
        entry(textMsg("user", "Next step"), "2026-12-03T12:01:00Z"),
      ],
      budgetTokens: 200,
      keepRecentToolTurns: 0,
    });
    expect(reCompacted.compacted).toBe(true);
    // Survives pruning into the placeholder block as well!
    const prunedRecBlock = reCompacted.entries[2]?.message.content[0] as Record<string, unknown> | undefined;
    expect(prunedRecBlock?.toolScopes).toContainEqual(execScope);

    await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: "thr_scope_pass2",
        runId: newId("run"),
        audienceUserId: null,
        sourceChannelId: null,
        agentId: agentOwner.id,
      },
      reCompacted,
      server.deps.now(),
    );

    // 4. Revoke exec@acme-example.test from agentOwner (while keeping ops@acme-example.test active):
    //    both Archive #1 AND multi-pass Archive #2 now omit execMailExcerpt, while wikiExcerpt stays visible!
    await server.deps.db
      .delete(schema.agentMailboxes)
      .where(
        and(
          eq(schema.agentMailboxes.agentId, agentOwner.id),
          eq(schema.agentMailboxes.accountId, execMail.id),
        ),
      );
    const afterMailboxRevoke = await runTool(
      ctxFor({ agent: agentOwner, channel: chan, threadId: "thr_scope", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(afterMailboxRevoke.content).not.toContain(execMailExcerpt);
    expect(afterMailboxRevoke.content).not.toContain(internalSummary);
    expect(afterMailboxRevoke.content).toContain("omitted (tool access restricted)");
    expect(afterMailboxRevoke.content).toContain(wikiExcerpt);

    const pass2AfterRevoke = await runTool(
      ctxFor({ agent: agentOwner, channel: chan, threadId: "thr_scope_pass2", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(pass2AfterRevoke.content).not.toContain(execMailExcerpt);
    expect(pass2AfterRevoke.content).toContain("omitted (tool access restricted)");

    // 5. Revoke open_wiki_page grant -> wikiExcerpt is now omitted too!
    await server.deps.db.insert(schema.agentGrants).values({
      agentId: agentOwner.id,
      workspaceId: workspaceA,
      connectionId: "",
      scope: "deny:open_wiki_page",
    });
    const afterWikiDeny = await runTool(
      ctxFor({ agent: agentOwner, channel: chan, threadId: "thr_scope", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(afterWikiDeny.content).not.toContain(wikiExcerpt);
  });

  test("Finding 2: archiveCompactedSpan serializes with message deletion/retraction and scrubs stale pre-loaded entries", async () => {
    const [chan] = await server.deps.db
      .insert(schema.channels)
      .values({ id: newId("ch"), workspaceId: workspaceA, name: "race-scrub-chan", visibility: "public" })
      .returning();
    if (!chan) throw new Error("missing race-scrub-chan");
    const owner = { workspaceId: workspaceA, userId: anaId, role: "owner" as const, handle: "ana" };

    const deletedBody = "preloaded-deleted-message-alpha";
    const retractedBody = "preloaded-retracted-message-beta";
    const survivingBody = "surviving-normal-message-gamma";
    const { message: mDel } = await postMessage(server.deps, {
      workspaceId: workspaceA,
      channel: chan,
      author: { type: "person", id: anaId },
      body: deletedBody,
      clientId: null,
    });
    const { message: mRetract } = await postMessage(server.deps, {
      workspaceId: workspaceA,
      channel: chan,
      author: { type: "person", id: anaId },
      body: retractedBody,
      clientId: null,
    });
    const { message: mKeep } = await postMessage(server.deps, {
      workspaceId: workspaceA,
      channel: chan,
      author: { type: "person", id: anaId },
      body: survivingBody,
      clientId: null,
    });

    // Simulate a run that already loaded all three messages BEFORE mDel is deleted and mRetract is retracted.
    const staleEntries: schema.ArchivedCompactionEntry[] = [
      { role: "user", sourceMessageId: mDel.id, content: [{ type: "text", text: `Ana: ${deletedBody}` }] },
      {
        role: "user",
        sourceMessageId: mRetract.id,
        content: [{ type: "text", text: `Ana: ${retractedBody}` }],
      },
      { role: "user", sourceMessageId: mKeep.id, content: [{ type: "text", text: `Ana: ${survivingBody}` }] },
    ];

    const [delRow] = await server.deps.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, mDel.id));
    if (!delRow) throw new Error("missing mDel");
    await deleteMessage(server.deps, owner, delRow);
    await server.deps.db
      .update(schema.messages)
      .set({ meta: { retracted: true } })
      .where(eq(schema.messages.id, mRetract.id));

    // Late archiveCompactedSpan inserts AFTER deletion/retraction: MUST scrub before persisting!
    const lateRun = newId("run");
    const inserted = await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: "thr_late_scrub",
        runId: lateRun,
        audienceUserId: null,
        sourceChannelId: null,
      },
      {
        compacted: true,
        archiveSummary: "[Context compacted: omitted 3 earlier message(s)]",
        archivedTokenCount: 90,
        archivedEntries: staleEntries,
      },
      server.deps.now(),
    );
    expect(inserted?.inserted).toBe(true);
    const [savedLate] = await server.deps.db
      .select()
      .from(schema.threadCompactionArchives)
      .where(eq(schema.threadCompactionArchives.runId, lateRun));
    expect(savedLate?.entriesJson.map((e) => (e.content[0] as { text?: string } | undefined)?.text)).toEqual([
      "[message removed]",
      "[message removed]",
      `Ana: ${survivingBody}`,
    ]);
    const lateRecall = await runTool(
      ctxFor({ channel: chan, threadId: "thr_late_scrub", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(lateRecall.content).not.toContain(deletedBody);
    expect(lateRecall.content).not.toContain(retractedBody);
    expect(lateRecall.content).toContain(survivingBody);

    // Concurrent race: deleteMessage and archiveCompactedSpan running together never deadlock or leak deleted text.
    for (let i = 0; i < 4; i++) {
      const raceBody = `concurrent-race-message-iter-${i}`;
      const { message: mRace } = await postMessage(server.deps, {
        workspaceId: workspaceA,
        channel: chan,
        author: { type: "person", id: anaId },
        body: raceBody,
        clientId: null,
      });
      const [raceRow] = await server.deps.db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, mRace.id));
      if (!raceRow) throw new Error("missing raceRow");
      const raceRun = newId("run");
      await Promise.all([
        deleteMessage(server.deps, owner, raceRow),
        archiveCompactedSpan(
          server.deps.db,
          {
            workspaceId: workspaceA,
            channelId: chan.id,
            threadId: `thr_race_${i}`,
            runId: raceRun,
            audienceUserId: null,
            sourceChannelId: null,
          },
          {
            compacted: true,
            archiveSummary: "[Context compacted: omitted 1 earlier message(s)]",
            archivedTokenCount: 30,
            archivedEntries: [
              {
                role: "user",
                sourceMessageId: mRace.id,
                content: [{ type: "text", text: `Ana: ${raceBody}` }],
              },
            ],
          },
          server.deps.now(),
        ),
      ]);
      const raceRecall = await runTool(
        ctxFor({ channel: chan, threadId: `thr_race_${i}`, runId: newId("run") }),
        [recallCompactedHistory],
        "recall_compacted_history",
        {},
      );
      expect(raceRecall.content).not.toContain(raceBody);
    }
  });

  test("Finding 6: recall_compacted_history paginates >20,000-char entries losslessly below TOOL_OUTPUT_MAX via cursor", async () => {
    const [chan] = await server.deps.db
      .insert(schema.channels)
      .values({ id: newId("ch"), workspaceId: workspaceA, name: "paginate-large", visibility: "public" })
      .returning();
    if (!chan) throw new Error("missing paginate-large channel");

    // Construct a deterministic >28,000-char entry (exceeds TOOL_OUTPUT_MAX = 20,000).
    const parts = Array.from({ length: 950 }, (_, i) => `CHUNK_${String(i).padStart(4, "0")}_DATA_LINE_TEXT`);
    const hugeEntry = `${parts.join(" ")}\nEND_SENTINEL_OMEGA`;
    expect(hugeEntry.length).toBeGreaterThan(24_000);

    const tArchive = new Date("2026-12-04T10:00:00.000Z");
    const inserted = await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: "thr_huge",
        runId: newId("run"),
        audienceUserId: null,
        sourceChannelId: null,
      },
      {
        compacted: true,
        archiveSummary: "[Context compacted: omitted 1 huge message]",
        archivedTokenCount: 7000,
        archivedEntries: [
          {
            role: "user",
            createdAt: "2026-12-04T09:59:00Z",
            content: [{ type: "text", text: hugeEntry }],
          },
        ],
      },
      tArchive,
    );
    if (!inserted) throw new Error("expected huge archive insert");

    // 1. Default maxChars (16,000) stays strictly below TOOL_OUTPUT_MAX (20,000) and never triggers […cut].
    const defaultPage = await runTool(
      ctxFor({ channel: chan, threadId: "thr_huge", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      { archiveId: inserted.id },
    );
    expect(defaultPage.isError).toBe(false);
    expect(defaultPage.content.length).toBeLessThan(20_000);
    expect(defaultPage.content).not.toContain("[…cut]");
    expect(defaultPage.content).toContain('cursor="v1:');

    // 2. Paginate through the entire archive in 8,000-char slices, inserting a newer archive mid-pagination
    //    to prove cursor anchoring prevents drift, and verify 100% lossless character-for-character reassembly!
    let cursor: string | undefined;
    let pages = 0;
    const bodySlices: string[] = [];
    const cursorRe =
      /\n\n\[Truncated at \d+ chars \(archive [^,]+, total \d+ chars\)\. Call recall_compacted_history with cursor="([^"]+)" to continue\.\]$/;

    while (pages < 10) {
      const res = await runTool(
        ctxFor({ channel: chan, threadId: "thr_huge", runId: newId("run") }),
        [recallCompactedHistory],
        "recall_compacted_history",
        cursor ? { maxChars: 8000, cursor } : { maxChars: 8000 },
      );
      expect(res.isError).toBe(false);
      expect(res.content.length).toBeLessThan(20_000);
      expect(res.content).not.toContain("[…cut]");
      pages++;

      if (pages === 1) {
        // Insert a brand-new archive strictly newer than tArchive mid-pagination.
        await archiveCompactedSpan(
          server.deps.db,
          {
            workspaceId: workspaceA,
            channelId: chan.id,
            threadId: "thr_huge",
            runId: newId("run"),
            audienceUserId: null,
            sourceChannelId: null,
          },
          {
            compacted: true,
            archiveSummary: "[Context compacted: newer unrelated span]",
            archivedTokenCount: 10,
            archivedEntries: [{ role: "user", content: [{ type: "text", text: "Brand new later message" }] }],
          },
          new Date("2026-12-04T10:05:00.000Z"),
        );
      }

      const match = res.content.match(cursorRe);
      if (match?.[1]) {
        bodySlices.push(res.content.slice(0, match.index));
        cursor = match[1];
      } else {
        bodySlices.push(res.content);
        break;
      }
    }

    expect(pages).toBeGreaterThanOrEqual(4);
    const reassembled = bodySlices.join("");
    const expectedFull = `Archive ${inserted.id} (7000 tokens, ${tArchive.toISOString()})\n[Context compacted: omitted 1 huge message]\n[2026-12-04T09:59:00Z] user: ${hugeEntry}`;
    expect(reassembled).toBe(expectedFull);
    expect(reassembled).toContain("CHUNK_0000_DATA_LINE_TEXT");
    expect(reassembled).toContain("CHUNK_0949_DATA_LINE_TEXT");
    expect(reassembled).toContain("END_SENTINEL_OMEGA");
  });

  test("Round 2 Finding 1: enforces toolScopes on pause/private/commentary text and fails closed on incomplete legacy cross-run results", async () => {
    const [chan] = await server.deps.db
      .insert(schema.channels)
      .values({ id: newId("ch"), workspaceId: workspaceA, name: "r2-f1-scopes", visibility: "public" })
      .returning();
    if (!chan) throw new Error("missing r2-f1-scopes channel");

    const [agent] = await server.deps.db
      .insert(schema.agents)
      .values({
        id: newId("agt"),
        workspaceId: workspaceA,
        name: "BriefAgent",
        handle: "brief-agent",
        model: "claude-haiku-5-5",
        ownerUserId: anaId,
        appearance: { color: "blue", eyes: "dot", adornment: "none" },
      })
      .returning();
    if (!agent) throw new Error("missing agent");

    const policy: schema.MailPolicyRow = {
      folders: [],
      senderAllowlist: [],
      lookbackDays: null,
      recipientAllowlist: [],
      sendsPerDay: 0,
      autoSend: false,
      senderAddress: null,
    };
    const [boardMail, teamMail] = await server.deps.db
      .insert(schema.mailConnections)
      .values([
        {
          id: newId("mlc"),
          workspaceId: workspaceA,
          provider: "imap",
          via: "imap",
          address: "board@acme-example.test",
          label: "Board Inbox",
          status: "active",
          createdBy: anaId,
        },
        {
          id: newId("mlc"),
          workspaceId: workspaceA,
          provider: "imap",
          via: "imap",
          address: "team@acme-example.test",
          label: "Team Inbox",
          status: "active",
          createdBy: anaId,
        },
      ])
      .returning();
    if (!boardMail || !teamMail) throw new Error("missing mail connections");

    await server.deps.db.insert(schema.agentMailboxes).values([
      { agentId: agent.id, accountId: boardMail.id, workspaceId: workspaceA, level: "read", policy },
      { agentId: agent.id, accountId: teamMail.id, workspaceId: workspaceA, level: "read", policy },
    ]);
    await server.deps.db.insert(schema.agentGrants).values({
      agentId: agent.id,
      workspaceId: workspaceA,
      connectionId: "",
      scope: "wiki:read",
    });

    const boardScope: schema.ArchivedToolScope = {
      agentId: agent.id,
      toolName: "mail_read",
      mailAccount: "board@acme-example.test",
    };
    const wikiScope: schema.ArchivedToolScope = {
      agentId: agent.id,
      toolName: "open_wiki_page",
    };
    const pauseNote = "pause-frame-board-summary-alpha";
    const privateTurnNote = "private-assistant-board-summary-beta";
    const commentaryNote = "commentary-alongside-wiki-board-gamma";

    // Archive 1: pause frame, private non-posted assistant turn, and assistant commentary alongside tool_use,
    // all stamped with the accumulated toolScopes observed earlier in the run (as runtime.ts now does).
    await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: "thr_private_frames",
        runId: newId("run"),
        audienceUserId: null,
        sourceChannelId: null,
        agentId: agent.id,
      },
      {
        compacted: true,
        archiveSummary: "[Context compacted: omitted 3 private assistant frame(s)]",
        archivedTokenCount: 140,
        archivedEntries: [
          {
            role: "assistant",
            incompleteTurn: true,
            agentId: agent.id,
            toolScopes: [boardScope],
            content: [{ type: "text", text: `Pausing after reading board mail: ${pauseNote}` }],
          },
          {
            role: "assistant",
            agentId: agent.id,
            toolScopes: [boardScope],
            content: [{ type: "text", text: `Unposted internal turn: ${privateTurnNote}` }],
          },
          {
            role: "assistant",
            agentId: agent.id,
            toolScopes: [boardScope, wikiScope],
            content: [
              { type: "text", text: `Cross-checking board mail: ${commentaryNote}` },
              { type: "tool_use", id: "tu_w2", name: "open_wiki_page", input: { slug: "roadmap" } },
            ],
          },
        ],
      },
      server.deps.now(),
    );

    // While board@acme-example.test is granted, the same agent can recall all three frames.
    const beforeRevoke = await runTool(
      ctxFor({ agent, channel: chan, threadId: "thr_private_frames", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(beforeRevoke.content).toContain(pauseNote);
    expect(beforeRevoke.content).toContain(privateTurnNote);
    expect(beforeRevoke.content).toContain(commentaryNote);
    expect(beforeRevoke.content).toContain("open_wiki_page");
    expect(beforeRevoke.toolScopes).toContainEqual(boardScope);

    // Revoke board@acme-example.test (keeping team@acme-example.test + wiki:read active):
    // ALL three board-derived text frames MUST be omitted, while the independent open_wiki_page call stays readable!
    await server.deps.db
      .delete(schema.agentMailboxes)
      .where(
        and(eq(schema.agentMailboxes.agentId, agent.id), eq(schema.agentMailboxes.accountId, boardMail.id)),
      );
    const afterRevoke = await runTool(
      ctxFor({ agent, channel: chan, threadId: "thr_private_frames", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(afterRevoke.content).not.toContain(pauseNote);
    expect(afterRevoke.content).not.toContain(privateTurnNote);
    expect(afterRevoke.content).not.toContain(commentaryNote);
    expect(afterRevoke.content).toContain("open_wiki_page");

    // Archive 2: legacy cross-run archive whose `runs` row STILL exists for the SAME agent, containing:
    // (a) an orphan tool_result with NO paired tool_use / toolName, and
    // (b) a mail_read tool_result with NO mailAccount (even though agent still has team@acme-example.test).
    const legacyRunId = newId("run");
    await server.deps.db.insert(schema.runs).values({
      id: legacyRunId,
      workspaceId: workspaceA,
      channelId: chan.id,
      threadId: "thr_legacy_orphan",
      agentId: agent.id,
      model: agent.model,
      status: "done",
      what: "legacy run",
    });
    const orphanBody = "legacy-unverified-tool-result-delta";
    const noMailboxBody = "legacy-missing-mailbox-account-epsilon";
    await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: "thr_legacy_orphan",
        runId: legacyRunId,
        audienceUserId: null,
        sourceChannelId: null,
      },
      {
        compacted: true,
        archiveSummary: "[Context compacted: legacy orphan tool results]",
        archivedTokenCount: 80,
        archivedEntries: [
          {
            role: "user",
            content: [
              { type: "tool_result", toolUseId: "tu_orphan_1", content: orphanBody, isError: false },
              {
                type: "tool_result",
                toolUseId: "tu_mail_no_acct",
                toolName: "mail_read",
                content: noMailboxBody,
                isError: false,
              },
            ],
          },
        ],
      },
      server.deps.now(),
    );

    const sameAgentLaterRun = await runTool(
      ctxFor({ agent, channel: chan, threadId: "thr_legacy_orphan", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(sameAgentLaterRun.content).not.toContain(orphanBody);
    expect(sameAgentLaterRun.content).not.toContain(noMailboxBody);
    expect(sameAgentLaterRun.content).toContain("omitted (tool access restricted)");
  });

  test("Round 2 Finding 2: recall_compacted_history carries sourceMessageIds so delete before OR after re-archiving scrubs cleanly", async () => {
    const [chan] = await server.deps.db
      .insert(schema.channels)
      .values({ id: newId("ch"), workspaceId: workspaceA, name: "r2-f2-srcids", visibility: "public" })
      .returning();
    if (!chan) throw new Error("missing r2-f2-srcids channel");
    const owner = { workspaceId: workspaceA, userId: anaId, role: "owner" as const, handle: "ana" };

    const msgBeforeBody = "recalled-then-deleted-before-rearchive";
    const msgAfterBody = "7391"; // Short 4-char message: untagged substring scrub would NEVER match inside a recall block!
    const { message: mBefore } = await postMessage(server.deps, {
      workspaceId: workspaceA,
      channel: chan,
      author: { type: "person", id: anaId },
      body: msgBeforeBody,
      clientId: null,
    });
    const { message: mAfter } = await postMessage(server.deps, {
      workspaceId: workspaceA,
      channel: chan,
      author: { type: "person", id: anaId },
      body: msgAfterBody,
      clientId: null,
    });

    // Archive #1 stores both channel messages with their sourceMessageIds.
    await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: "thr_src_before",
        runId: newId("run"),
        audienceUserId: null,
        sourceChannelId: null,
      },
      {
        compacted: true,
        archiveSummary: "[Context compacted: original span A]",
        archivedTokenCount: 40,
        archivedEntries: [
          {
            role: "user",
            sourceMessageId: mBefore.id,
            content: [{ type: "text", text: `Ana: ${msgBeforeBody}` }],
          },
        ],
      },
      server.deps.now(),
    );
    await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: "thr_src_after",
        runId: newId("run"),
        audienceUserId: null,
        sourceChannelId: null,
      },
      {
        compacted: true,
        archiveSummary: "[Context compacted: original span B]",
        archivedTokenCount: 40,
        archivedEntries: [
          {
            role: "user",
            sourceMessageId: mAfter.id,
            content: [{ type: "text", text: `Ana: ${msgAfterBody}` }],
          },
        ],
      },
      server.deps.now(),
    );

    // Path A: recall mBefore -> delete mBefore -> compact & archive the run holding the recall result.
    const recalledBefore = await runTool(
      ctxFor({ channel: chan, threadId: "thr_src_before", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(recalledBefore.content).toContain(msgBeforeBody);
    expect(recalledBefore.sourceMessageIds).toEqual([mBefore.id]);

    const [rowBefore] = await server.deps.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, mBefore.id));
    if (!rowBefore) throw new Error("missing rowBefore");
    await deleteMessage(server.deps, owner, rowBefore);

    const recallBlockBefore: Extract<ModelMessage["content"][number], { type: "tool_result" }> & {
      agentId?: string;
      toolName?: string;
      sourceMessageIds?: string[];
    } = {
      type: "tool_result",
      toolUseId: "tu_rec_before",
      content: `${recalledBefore.content} ${"context ".repeat(70)}`,
      isError: false,
      agentId: agentA.id,
      toolName: "recall_compacted_history",
      sourceMessageIds: recalledBefore.sourceMessageIds,
    };
    const compactedBefore = await compactMessages({
      entries: [
        entry(textMsg("user", "Check earlier history"), "2026-12-04T10:00:00Z"),
        {
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "tu_rec_before", name: "recall_compacted_history", input: {} }],
          },
          createdAt: "2026-12-04T10:00:05Z",
          agentId: agentA.id,
        },
        {
          message: { role: "user", content: [recallBlockBefore] },
          createdAt: "2026-12-04T10:00:06Z",
          agentId: agentA.id,
          sourceMessageIds: recalledBefore.sourceMessageIds,
        },
        entry(textMsg("assistant", "Done."), "2026-12-04T10:00:10Z"),
        entry(textMsg("user", "Follow up"), "2026-12-04T10:01:00Z"),
      ],
      budgetTokens: 180,
      keepRecentToolTurns: 0,
    });
    expect(compactedBefore.compacted).toBe(true);
    // Pruning preserves sourceMessageIds on the surviving placeholder block too!
    const prunedBlockBefore = compactedBefore.entries[2]?.message.content[0] as
      | Record<string, unknown>
      | undefined;
    expect(prunedBlockBefore?.sourceMessageIds).toEqual([mBefore.id]);

    const runBeforeReArchive = newId("run");
    await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: "thr_rearchived_before",
        runId: runBeforeReArchive,
        audienceUserId: null,
        sourceChannelId: null,
        agentId: agentA.id,
      },
      compactedBefore,
      server.deps.now(),
    );
    const recallAfterInsert = await runTool(
      ctxFor({ channel: chan, threadId: "thr_rearchived_before", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(recallAfterInsert.content).not.toContain(msgBeforeBody);
    expect(recallAfterInsert.content).toContain("[message removed]");

    // Path B: recall short message mAfter ("7391") -> re-archive while live -> THEN delete mAfter -> scrubbed!
    const recalledAfter = await runTool(
      ctxFor({ channel: chan, threadId: "thr_src_after", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(recalledAfter.content).toContain(msgAfterBody);
    expect(recalledAfter.sourceMessageIds).toEqual([mAfter.id]);

    await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: "thr_rearchived_after",
        runId: newId("run"),
        audienceUserId: null,
        sourceChannelId: null,
        agentId: agentA.id,
      },
      {
        compacted: true,
        archiveSummary: "[Context compacted: re-archived recall result]",
        archivedTokenCount: 60,
        archivedEntries: [
          {
            role: "user",
            agentId: agentA.id,
            sourceMessageIds: recalledAfter.sourceMessageIds,
            content: [
              {
                type: "tool_result",
                toolUseId: "tu_rec_after",
                content: recalledAfter.content,
                isError: false,
                agentId: agentA.id,
                toolName: "recall_compacted_history",
                sourceMessageIds: recalledAfter.sourceMessageIds,
              },
            ],
          },
        ],
      },
      server.deps.now(),
    );
    // Multi-pass recall-of-recall still carries sourceMessageIds while live!
    const pass2Live = await runTool(
      ctxFor({ channel: chan, threadId: "thr_rearchived_after", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(pass2Live.content).toContain(msgAfterBody);
    expect(pass2Live.sourceMessageIds).toEqual([mAfter.id]);

    // Now delete mAfter -> forgetMessageText scrubs the re-archived entry via sourceMessageIds!
    const [rowAfter] = await server.deps.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, mAfter.id));
    if (!rowAfter) throw new Error("missing rowAfter");
    await deleteMessage(server.deps, owner, rowAfter);

    const pass2AfterDelete = await runTool(
      ctxFor({ channel: chan, threadId: "thr_rearchived_after", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(pass2AfterDelete.content).not.toContain(msgAfterBody);
    expect(pass2AfterDelete.content).toContain("[message removed]");
  });

  test("Round 2 Finding 5: recall cursor binds query filter and slices strictly at UTF-16 code-point boundaries", async () => {
    const [chan] = await server.deps.db
      .insert(schema.channels)
      .values({ id: newId("ch"), workspaceId: workspaceA, name: "r2-f5-cursor-utf16", visibility: "public" })
      .returning();
    if (!chan) throw new Error("missing r2-f5-cursor-utf16 channel");

    const t1 = new Date("2026-12-04T11:00:00.000Z");
    const matchingPayload = `TARGET_FILTER_ALPHA ${"matching-segment ".repeat(40)}END_MATCH_MARKER`;
    const noiseLine = "UNRELATED_NOISE_ENTRY_SHOULD_NOT_APPEAR";
    const insertedQuery = await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: "thr_query_cursor",
        runId: newId("run"),
        audienceUserId: null,
        sourceChannelId: null,
      },
      {
        compacted: true,
        archiveSummary: "[Context compacted: mixed entries]",
        archivedTokenCount: 300,
        archivedEntries: [
          { role: "user", createdAt: "2026-12-04T10:58:00Z", content: [{ type: "text", text: noiseLine }] },
          {
            role: "user",
            createdAt: "2026-12-04T10:59:00Z",
            content: [{ type: "text", text: matchingPayload }],
          },
        ],
      },
      t1,
    );
    if (!insertedQuery) throw new Error("missing query archive");

    const cursorRe =
      /\n\n\[Truncated at \d+ chars \(archive [^,]+, total \d+ chars\)\. Call recall_compacted_history with cursor="([^"]+)" to continue\.\]$/;

    // (a) Follow cursor-only instructions (omitting `query` on page 2+) -> preserves exact filtered view!
    const page1 = await runTool(
      ctxFor({ channel: chan, threadId: "thr_query_cursor", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      { query: "TARGET_FILTER_ALPHA", maxChars: 240 },
    );
    expect(page1.isError).toBe(false);
    expect(page1.content).not.toContain(noiseLine);
    const m1 = page1.content.match(cursorRe);
    if (!m1?.[1]) throw new Error("expected continuation cursor on page 1");

    // Passing a DIFFERENT query with the cursor is rejected with a clear validation error.
    const mismatched = await runTool(
      ctxFor({ channel: chan, threadId: "thr_query_cursor", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      { query: "DIFFERENT_QUERY", cursor: m1[1], maxChars: 240 },
    );
    expect(mismatched.isError).toBe(true);
    expect(mismatched.content).toContain("does not match");

    // Continue using cursor ONLY (without repeating `query`) until finished.
    const filteredSlices: string[] = [page1.content.slice(0, m1.index)];
    let nextCur: string | undefined = m1[1];
    let guard = 0;
    while (nextCur && guard++ < 15) {
      const page = await runTool(
        ctxFor({ channel: chan, threadId: "thr_query_cursor", runId: newId("run") }),
        [recallCompactedHistory],
        "recall_compacted_history",
        { cursor: nextCur, maxChars: 240 },
      );
      expect(page.isError).toBe(false);
      expect(page.content).not.toContain(noiseLine);
      const mm = page.content.match(cursorRe);
      if (mm?.[1]) {
        filteredSlices.push(page.content.slice(0, mm.index));
        nextCur = mm[1];
      } else {
        filteredSlices.push(page.content);
        nextCur = undefined;
      }
    }
    const fullFiltered = filteredSlices.join("");
    expect(fullFiltered).not.toContain(noiseLine);
    expect(fullFiltered).toBe(
      `Archive ${insertedQuery.id} (300 tokens, ${t1.toISOString()})\n[Context compacted: mixed entries]\n[2026-12-04T10:59:00Z] user: ${matchingPayload}`,
    );

    // (b) Paginate right across supplementary Unicode characters (😀 U+1F600 and 𐐀 U+10400) with zero unpaired surrogates!
    const unpairedSurrogateRe = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const t2 = new Date("2026-12-04T11:05:00.000Z");
    // Repeat pairs with both even and odd alignments so maxChars=201 guaranteed hits mid-pair boundaries!
    const unicodeText = `${"😀𐐀".repeat(160)}A${"😀𐐀".repeat(160)}END_UTF16`;
    const insertedUnicode = await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: "thr_utf16",
        runId: newId("run"),
        audienceUserId: null,
        sourceChannelId: null,
      },
      {
        compacted: true,
        archiveSummary: "[Context compacted: unicode span]",
        archivedTokenCount: 400,
        archivedEntries: [
          { role: "user", createdAt: "2026-12-04T11:04:00Z", content: [{ type: "text", text: unicodeText }] },
        ],
      },
      t2,
    );
    if (!insertedUnicode) throw new Error("missing unicode archive");

    const unicodeSlices: string[] = [];
    let uCur: string | undefined;
    let uPages = 0;
    while (uPages < 20) {
      const res = await runTool(
        ctxFor({ channel: chan, threadId: "thr_utf16", runId: newId("run") }),
        [recallCompactedHistory],
        "recall_compacted_history",
        uCur ? { cursor: uCur, maxChars: 201 } : { maxChars: 201 },
      );
      expect(res.isError).toBe(false);
      // Zero unpaired UTF-16 surrogates in ANY page!
      expect(unpairedSurrogateRe.test(res.content)).toBe(false);
      uPages++;
      const um = res.content.match(cursorRe);
      if (um?.[1]) {
        unicodeSlices.push(res.content.slice(0, um.index));
        uCur = um[1];
      } else {
        unicodeSlices.push(res.content);
        break;
      }
    }
    expect(uPages).toBeGreaterThanOrEqual(6);
    expect(unicodeSlices.join("")).toBe(
      `Archive ${insertedUnicode.id} (400 tokens, ${t2.toISOString()})\n[Context compacted: unicode span]\n[2026-12-04T11:04:00Z] user: ${unicodeText}`,
    );
  });

  test("Round 3 Finding 1: enforces inherited entry.toolScopes before serializing tool_use.input and carries inherited scopes", async () => {
    const [chan] = await server.deps.db
      .insert(schema.channels)
      .values({ id: newId("ch"), workspaceId: workspaceA, name: "r3-f1-tooluse-args", visibility: "public" })
      .returning();
    if (!chan) throw new Error("missing r3-f1-tooluse-args channel");

    const [agent] = await server.deps.db
      .insert(schema.agents)
      .values({
        id: newId("agt"),
        workspaceId: workspaceA,
        name: "ArgsAgent",
        handle: "args-agent",
        model: "claude-haiku-5-5",
        ownerUserId: anaId,
        appearance: { color: "blue", eyes: "dot", adornment: "none" },
      })
      .returning();
    if (!agent) throw new Error("missing agent");

    const policy: schema.MailPolicyRow = {
      folders: [],
      senderAllowlist: [],
      lookbackDays: null,
      recipientAllowlist: [],
      sendsPerDay: 0,
      autoSend: false,
      senderAddress: null,
    };
    const [privMail] = await server.deps.db
      .insert(schema.mailConnections)
      .values({
        id: newId("mlc"),
        workspaceId: workspaceA,
        provider: "imap",
        via: "imap",
        address: "legal@acme-example.test",
        label: "Legal Inbox",
        status: "active",
        createdBy: anaId,
      })
      .returning();
    if (!privMail) throw new Error("missing legal mail connection");

    await server.deps.db.insert(schema.agentMailboxes).values({
      agentId: agent.id,
      accountId: privMail.id,
      workspaceId: workspaceA,
      level: "read",
      policy,
    });
    await server.deps.db.insert(schema.agentGrants).values({
      agentId: agent.id,
      workspaceId: workspaceA,
      connectionId: "",
      scope: "wiki:read",
    });

    const legalScope: schema.ArchivedToolScope = {
      agentId: agent.id,
      toolName: "mail_read",
      mailAccount: "legal@acme-example.test",
    };
    const wikiScope: schema.ArchivedToolScope = {
      agentId: agent.id,
      toolName: "open_wiki_page",
    };
    const copiedMailArg = "legal-settlement-clause-nine";

    // Turn 2 assistant entry calls still-granted `open_wiki_page` passing text copied from Turn 1's `mail_read`.
    await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: "thr_r3_args",
        runId: newId("run"),
        audienceUserId: null,
        sourceChannelId: null,
        agentId: agent.id,
      },
      {
        compacted: true,
        archiveSummary: "[Context compacted: omitted tool_use carrying inherited scope]",
        archivedTokenCount: 90,
        archivedEntries: [
          {
            role: "assistant",
            agentId: agent.id,
            toolScopes: [legalScope, wikiScope],
            content: [
              {
                type: "tool_use",
                id: "tu_wiki_copied",
                name: "open_wiki_page",
                input: { slug: copiedMailArg },
              },
            ],
          },
        ],
      },
      server.deps.now(),
    );

    // While legal@acme-example.test is still granted, arguments are serialized AND inherited legalScope is carried!
    const whileGranted = await runTool(
      ctxFor({ agent, channel: chan, threadId: "thr_r3_args", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(whileGranted.content).toContain(copiedMailArg);
    expect(whileGranted.toolScopes).toContainEqual(legalScope);
    expect(whileGranted.toolScopes).toContainEqual(wikiScope);

    // Revoke legal@acme-example.test (keeping wiki:read / open_wiki_page granted!):
    // `tool_use.input` MUST NOT leak copiedMailArg!
    await server.deps.db
      .delete(schema.agentMailboxes)
      .where(
        and(eq(schema.agentMailboxes.agentId, agent.id), eq(schema.agentMailboxes.accountId, privMail.id)),
      );

    const afterRevoke = await runTool(
      ctxFor({ agent, channel: chan, threadId: "thr_r3_args", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(afterRevoke.content).not.toContain(copiedMailArg);
    expect(afterRevoke.content).toContain("open_wiki_page");
    expect(afterRevoke.content).toContain("arguments omitted (inherited tool access restricted)");
  });

  test("Round 3 Finding 2: propagates requesterScoped onto later private assistant/pause/tool frames in separate spans", async () => {
    const [chan] = await server.deps.db
      .insert(schema.channels)
      .values({ id: newId("ch"), workspaceId: workspaceA, name: "r3-f2-req-scoped", visibility: "public" })
      .returning();
    if (!chan) throw new Error("missing r3-f2-req-scoped channel");

    const anaRunId = newId("run");
    const privateSummary = "requester-scoped-payroll-summary-r3";
    const pauseSummary = "requester-scoped-pause-thought-r3";
    const toolArgSummary = "requester-scoped-tool-arg-r3";

    // Simulate Span 2 from later in Ana's run (AFTER Span 1 already dropped the original search tool_result):
    // contains ONLY private assistant turn, pause frame, and tool_use stamped with requesterScoped: true.
    const span2Compacted = await compactMessages({
      entries: [
        entry(textMsg("user", "Follow up on the earlier search"), "2026-12-04T12:00:00Z"),
        {
          message: { role: "assistant", content: [{ type: "text", text: `Thinking: ${pauseSummary}` }] },
          createdAt: "2026-12-04T12:00:05Z",
          incompleteTurn: true,
          agentId: agentA.id,
          requesterScoped: true,
        },
        {
          message: {
            role: "assistant",
            content: [{ type: "text", text: `Private draft: ${privateSummary} ${"details ".repeat(70)}` }],
          },
          createdAt: "2026-12-04T12:00:10Z",
          agentId: agentA.id,
          requesterScoped: true,
        },
        {
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "tu_r3_s", name: "remember", input: { text: toolArgSummary } }],
          },
          createdAt: "2026-12-04T12:00:15Z",
          agentId: agentA.id,
          requesterScoped: true,
        },
        {
          message: {
            role: "user",
            content: [{ type: "tool_result", toolUseId: "tu_r3_s", content: "Saved.", isError: false }],
          },
          createdAt: "2026-12-04T12:00:16Z",
          agentId: agentA.id,
          requesterScoped: true,
        },
        entry(textMsg("assistant", "All set."), "2026-12-04T12:00:20Z"),
        entry(textMsg("user", "New topic"), "2026-12-04T12:01:00Z"),
      ],
      budgetTokens: 90,
      keepRecentToolTurns: 0,
    });
    expect(span2Compacted.compacted).toBe(true);
    expect(hasRequesterScopedBlocks(span2Compacted.archivedEntries)).toBe(true);

    // Runtime audience selection restricts Span 2 to Ana (never null/shared)!
    const span2Audience = hasRequesterScopedBlocks(span2Compacted.archivedEntries) ? anaId : null;
    expect(span2Audience).toBe(anaId);
    await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: "thr_r3_req",
        runId: anaRunId,
        audienceUserId: span2Audience,
        sourceChannelId: null,
        agentId: agentA.id,
      },
      span2Compacted,
      server.deps.now(),
    );

    // Ana's own run can recall it, and recall propagates requesterScoped: true!
    const anaRecall = await runTool(
      ctxFor({ channel: chan, threadId: "thr_r3_req", runId: anaRunId }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(anaRecall.content).toContain(privateSummary);
    expect(anaRecall.content).toContain(pauseSummary);
    expect(anaRecall.requesterScoped).toBe(true);

    // Beto (another requester/run) in the SAME shared thread gets ZERO disclosure (both public and draft)!
    const betoPublic = await runTool(
      ctxFor({ channel: chan, threadId: "thr_r3_req", runId: newId("run"), draftFor: null }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(betoPublic.content).not.toContain(privateSummary);
    expect(betoPublic.content).not.toContain(pauseSummary);
    expect(betoPublic.content).not.toContain(toolArgSummary);

    const betoDraft = await runTool(
      ctxFor({ channel: chan, threadId: "thr_r3_req", runId: newId("run"), draftFor: betoId }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(betoDraft.content).not.toContain(privateSummary);
    expect(betoDraft.content).not.toContain(pauseSummary);
    expect(betoDraft.content).not.toContain(toolArgSummary);

    // Defense-in-depth: even if an archive row had audienceUserId: null with entry.requesterScoped: true,
    // another run still omits all requester-scoped private assistant/pause/tool_use frames!
    await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: "thr_r3_req_legacy",
        runId: newId("run"),
        audienceUserId: null,
        sourceChannelId: null,
        agentId: agentA.id,
      },
      span2Compacted,
      server.deps.now(),
    );
    const otherRunLegacy = await runTool(
      ctxFor({ channel: chan, threadId: "thr_r3_req_legacy", runId: newId("run"), draftFor: null }),
      [recallCompactedHistory],
      "recall_compacted_history",
      {},
    );
    expect(otherRunLegacy.content).not.toContain(privateSummary);
    expect(otherRunLegacy.content).not.toContain(pauseSummary);
    expect(otherRunLegacy.content).not.toContain(toolArgSummary);
  });

  test("Round 3 Finding 3: recall cursor pins archiveId filter so cursor-only continuation never spills into older archives", async () => {
    const [chan] = await server.deps.db
      .insert(schema.channels)
      .values({
        id: newId("ch"),
        workspaceId: workspaceA,
        name: "r3-f3-archive-cursor",
        visibility: "public",
      })
      .returning();
    if (!chan) throw new Error("missing r3-f3-archive-cursor channel");

    const t1 = new Date("2026-12-04T13:00:00.000Z");
    const t2 = new Date("2026-12-04T13:05:00.000Z");
    const archive1Text = "OLDER_ARCHIVE_ONE_BODY_MUST_NOT_SPILL";
    const archive2Text = `PINNED_ARCHIVE_TWO_START ${"segment-block-data ".repeat(35)}PINNED_ARCHIVE_TWO_END`;

    const archive1 = await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: "thr_r3_pin",
        runId: newId("run"),
        audienceUserId: null,
        sourceChannelId: null,
      },
      {
        compacted: true,
        archiveSummary: "[Context compacted: older archive 1]",
        archivedTokenCount: 50,
        archivedEntries: [
          {
            role: "user",
            createdAt: "2026-12-04T12:59:00Z",
            content: [{ type: "text", text: archive1Text }],
          },
        ],
      },
      t1,
    );
    const archive2 = await archiveCompactedSpan(
      server.deps.db,
      {
        workspaceId: workspaceA,
        channelId: chan.id,
        threadId: "thr_r3_pin",
        runId: newId("run"),
        audienceUserId: null,
        sourceChannelId: null,
      },
      {
        compacted: true,
        archiveSummary: "[Context compacted: pinned archive 2]",
        archivedTokenCount: 250,
        archivedEntries: [
          {
            role: "user",
            createdAt: "2026-12-04T13:04:00Z",
            content: [{ type: "text", text: archive2Text }],
          },
        ],
      },
      t2,
    );
    if (!archive1 || !archive2) throw new Error("missing archives");

    const cursorRe =
      /\n\n\[Truncated at \d+ chars \(archive [^,]+, total \d+ chars\)\. Call recall_compacted_history with cursor="([^"]+)" to continue\.\]$/;

    // Page 1 pinned to archive2.id.
    const page1 = await runTool(
      ctxFor({ channel: chan, threadId: "thr_r3_pin", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      { archiveId: archive2.id, maxChars: 240 },
    );
    expect(page1.isError).toBe(false);
    expect(page1.content).not.toContain(archive1Text);
    const m1 = page1.content.match(cursorRe);
    if (!m1?.[1]) throw new Error("expected continuation cursor on pinned archive2");

    // Passing a conflicting archiveId with the cursor MUST fail with ToolInputError.
    const conflicting = await runTool(
      ctxFor({ channel: chan, threadId: "thr_r3_pin", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      { archiveId: archive1.id, cursor: m1[1], maxChars: 240 },
    );
    expect(conflicting.isError).toBe(true);
    expect(conflicting.content).toContain("archiveId");

    // Passing the same archiveId explicitly still succeeds.
    const sameArchiveExplicit = await runTool(
      ctxFor({ channel: chan, threadId: "thr_r3_pin", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      { archiveId: archive2.id, cursor: m1[1], maxChars: 240 },
    );
    expect(sameArchiveExplicit.isError).toBe(false);

    // Following ONLY the cursor (omitting archiveId) reassembles archive2 losslessly and NEVER spills into archive1!
    const slices: string[] = [page1.content.slice(0, m1.index)];
    let cur: string | undefined = m1[1];
    let guard = 0;
    while (cur && guard++ < 15) {
      const page = await runTool(
        ctxFor({ channel: chan, threadId: "thr_r3_pin", runId: newId("run") }),
        [recallCompactedHistory],
        "recall_compacted_history",
        { cursor: cur, maxChars: 240 },
      );
      expect(page.isError).toBe(false);
      expect(page.content).not.toContain(archive1Text);
      expect(page.content).not.toContain(archive1.id);
      const mm = page.content.match(cursorRe);
      if (mm?.[1]) {
        slices.push(page.content.slice(0, mm.index));
        cur = mm[1];
      } else {
        slices.push(page.content);
        cur = undefined;
      }
    }
    expect(slices.join("")).toBe(
      `Archive ${archive2.id} (250 tokens, ${t2.toISOString()})\n[Context compacted: pinned archive 2]\n[2026-12-04T13:04:00Z] user: ${archive2Text}`,
    );

    // Combined archiveId + query cursor also preserves BOTH filters across cursor-only continuation!
    const qPage1 = await runTool(
      ctxFor({ channel: chan, threadId: "thr_r3_pin", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      { archiveId: archive2.id, query: "PINNED_ARCHIVE_TWO", maxChars: 240 },
    );
    expect(qPage1.isError).toBe(false);
    const qm1 = qPage1.content.match(cursorRe);
    if (!qm1?.[1]) throw new Error("expected cursor for archiveId + query");
    const qPage2 = await runTool(
      ctxFor({ channel: chan, threadId: "thr_r3_pin", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      { cursor: qm1[1], maxChars: 240 },
    );
    expect(qPage2.isError).toBe(false);
    expect(qPage2.content).not.toContain(archive1Text);

    // Round 4 P2: Legacy 3-part and 4-part cursors (lacking the 5th archiveId pin field) accept an
    // explicit `archiveId`, return the selected archive's remaining passage, and emit an upgraded 5-part
    // `nextCursor` pinning that `archiveId`, while 5-part cursors (pinned OR unpinned) still reject conflicts!
    const legacy3Part = `v1:${t2.toISOString()}|${archive2.id}|200`;
    const fromLegacy3 = await runTool(
      ctxFor({ channel: chan, threadId: "thr_r3_pin", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      { archiveId: archive2.id, cursor: legacy3Part, maxChars: 240 },
    );
    expect(fromLegacy3.isError).toBe(false);
    expect(fromLegacy3.content).not.toContain(archive1Text);
    const l3Match = fromLegacy3.content.match(cursorRe);
    if (!l3Match?.[1]) throw new Error("expected upgraded 5-part cursor from legacy 3-part cursor");
    expect(l3Match[1].slice(3).split("|")).toEqual([t2.toISOString(), archive2.id, "440", "", archive2.id]);

    const encodedQuery = Buffer.from("PINNED_ARCHIVE_TWO", "utf8").toString("base64url");
    const legacy4Part = `v1:${t2.toISOString()}|${archive2.id}|200|${encodedQuery}`;
    const fromLegacy4 = await runTool(
      ctxFor({ channel: chan, threadId: "thr_r3_pin", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      { archiveId: archive2.id, cursor: legacy4Part, maxChars: 240 },
    );
    expect(fromLegacy4.isError).toBe(false);
    expect(fromLegacy4.content).not.toContain(archive1Text);
    const l4Match = fromLegacy4.content.match(cursorRe);
    if (!l4Match?.[1]) throw new Error("expected upgraded 5-part cursor from legacy 4-part cursor");
    expect(l4Match[1].slice(3).split("|")).toEqual([
      t2.toISOString(),
      archive2.id,
      "440",
      encodedQuery,
      archive2.id,
    ]);

    // Upgraded 5-part cursor rejects conflicting archiveId, and 5-part unpinned cursor rejects explicit archiveId!
    const upgradedConflict = await runTool(
      ctxFor({ channel: chan, threadId: "thr_r3_pin", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      { archiveId: archive1.id, cursor: l3Match[1], maxChars: 240 },
    );
    expect(upgradedConflict.isError).toBe(true);
    expect(upgradedConflict.content).toContain("archiveId");

    const unpinnedPage1 = await runTool(
      ctxFor({ channel: chan, threadId: "thr_r3_pin", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      { maxChars: 240 },
    );
    const unpinnedMatch = unpinnedPage1.content.match(cursorRe);
    if (!unpinnedMatch?.[1]) throw new Error("expected 5-part unpinned cursor");
    expect(unpinnedMatch[1].slice(3).split("|")).toHaveLength(5);
    expect(unpinnedMatch[1].slice(3).split("|")[4]).toBe("");
    const unpinnedConflict = await runTool(
      ctxFor({ channel: chan, threadId: "thr_r3_pin", runId: newId("run") }),
      [recallCompactedHistory],
      "recall_compacted_history",
      { archiveId: archive2.id, cursor: unpinnedMatch[1], maxChars: 240 },
    );
    expect(unpinnedConflict.isError).toBe(true);
    expect(unpinnedConflict.content).toContain("archiveId");
  });
});
