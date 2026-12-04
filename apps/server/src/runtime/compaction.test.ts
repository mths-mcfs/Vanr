import { describe, expect, test } from "bun:test";
import { contextWindowOf, DEFAULT_CONTEXT_WINDOW, MODELS } from "@vanr/engine/models/catalog";
import type { ModelMessage } from "@vanr/engine/models/types";
import {
  assertValidToolPairing,
  type CompactionEntry,
  compactMessages,
  computeHistoryBudget,
  countMessageTokens,
  HISTORY_FETCH_LIMIT,
} from "./compaction";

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
});
