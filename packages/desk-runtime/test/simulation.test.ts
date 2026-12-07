// A WhatsApp-style session end to end, offline: bursts go through the debounce queue, each batch runs
// one desk turn against the fake provider, and only a fenced batch persists its outcome.
import { describe, expect, test } from "bun:test";
import { anthropicProvider } from "@vanr/engine/models/anthropic";
import { fakeProvider } from "@vanr/engine/models/fake";
import { DebounceQueue } from "../src/debounce";
import { runDeskTurn } from "../src/loop";
import { MAX_PREFIX_TOKENS } from "../src/prompt-cache";
import type { DeskInbound, DeskTurnOutcome } from "../src/types";
import { catalogCalls, inbound, ledger, prefix, toolset } from "./support";

const QUIET_MS = 40;

function desk() {
  const persisted: { conversation: string; key: string; ids: string[]; outcome: DeskTurnOutcome }[] = [];
  const started: string[][] = [];
  const queue = new DebounceQueue<DeskInbound>({
    quietMs: QUIET_MS,
    maxWaitMs: 2000,
    run: async (batch) => {
      started.push(batch.items.map((i) => i.id));
      const result = await runDeskTurn({
        provider: fakeProvider(),
        model: "claude-haiku-5-5",
        prefix,
        tools: toolset,
        history: [],
        batch: batch.items,
        stage: "greeting",
        reserve: ledger().reserve,
        signal: batch.signal,
      });
      if (queue.fence(batch))
        persisted.push({
          conversation: batch.key,
          key: batch.batchIdempotencyKey,
          ids: batch.items.map((i) => i.id),
          outcome: result.outcome,
        });
    },
  });
  const settle = async () => {
    await Bun.sleep(QUIET_MS * 3);
    await queue.idle();
  };
  return { queue, persisted, started, settle };
}

describe("a simulated customer session", () => {
  test("a five-message burst gets one reply", async () => {
    const d = desk();
    for (const [i, text] of ["hi", "I want bread", "for tomorrow", "around 8am", "thanks"].entries()) {
      d.queue.push("wa:ana", inbound(`m${i}`, text));
      await Bun.sleep(5);
    }
    await d.settle();
    expect(d.started).toEqual([["m0", "m1", "m2", "m3", "m4"]]);
    expect(d.persisted).toHaveLength(1);
    expect(d.persisted[0]?.outcome.kind).toBe("replied");
  });

  test("a message during generation suppresses the stale turn; the next turn answers both", async () => {
    const d = desk();
    d.queue.push("wa:bia", inbound("b1", "what do you have? [[slow:60]]"));
    await Bun.sleep(QUIET_MS + 20);
    expect(d.started).toHaveLength(1);
    d.queue.push("wa:bia", inbound("b2", "gluten free if possible"));
    await Bun.sleep(QUIET_MS * 2);
    await d.queue.idle();
    await d.settle();
    expect(d.started).toEqual([["b1"], ["b1", "b2"]]);
    expect(d.persisted.map((p) => p.ids)).toEqual([["b1", "b2"]]);
  });

  test("catalog lookup, out-of-scope handoff and a knowledge gap, each in its own conversation", async () => {
    catalogCalls.length = 0;
    const d = desk();
    d.queue.push("wa:caio", inbound("c1", 'bread prices? [[tool:catalog_search {"query":"bread"}]]'));
    d.queue.push(
      "wa:duda",
      inbound("d1", 'fix my car [[tool:handoff_human {"reason":"out_of_scope","summary":"Car repair"}]]'),
    );
    d.queue.push(
      "wa:eva",
      inbound(
        "e1",
        'vegan? [[tool:handoff_human {"reason":"knowledge_gap","summary":"Vegan options","question":"Is the brioche vegan?"}]]',
      ),
    );
    await d.settle();
    const by = Object.fromEntries(d.persisted.map((p) => [p.conversation, p.outcome]));
    expect(catalogCalls).toEqual([{ query: "bread", limit: 5 }]);
    expect(by["wa:caio"]?.kind).toBe("replied");
    expect(by["wa:duda"]).toMatchObject({ kind: "handoff", reason: "out_of_scope" });
    expect(by["wa:eva"]).toEqual({
      kind: "gap",
      question: "Is the brioche vegan?",
      summary: "Vegan options",
      text: expect.any(String),
    });
  });

  test("the static prefix stays under its bound and goes to Anthropic with the 1 h marker", async () => {
    expect(prefix.tokens).toBeLessThan(MAX_PREFIX_TOKENS);
    let body: { system?: unknown; cache_control?: unknown } = {};
    const events = [
      {
        type: "message_start",
        message: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude-haiku-5-5",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "We open at 7am." } },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 6 },
      },
      { type: "message_stop" },
    ];
    const fetch = (async (_url: unknown, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    }) as unknown as typeof globalThis.fetch;
    const r = await runDeskTurn({
      provider: anthropicProvider("sk-test", { fetch }),
      model: "claude-haiku-5-5",
      prefix,
      tools: toolset,
      history: [],
      batch: [inbound("f1", "when do you open?")],
      stage: "greeting",
      reserve: ledger().reserve,
      signal: new AbortController().signal,
    });
    expect(r.outcome).toEqual({ kind: "replied", text: "We open at 7am." });
    expect(body.system).toEqual([
      { type: "text", text: prefix.system, cache_control: { type: "ephemeral", ttl: "1h" } },
    ]);
    expect(body.cache_control).toEqual({ type: "ephemeral" });
  });
});
