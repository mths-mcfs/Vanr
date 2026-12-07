import type { ModelEvent, ModelProvider, ModelRequest, Usage } from "@vanr/engine/models/types";
import type { ReserveStep } from "../src/loop";
import { compilePrefix } from "../src/prompt-cache";
import { DeskToolset } from "../src/tools";
import type { DeskInbound } from "../src/types";

export const prefix = compilePrefix({
  business: "Padaria Sol",
  persona: "Be warm and brief.",
  faq: [{ question: "Do you deliver?", answer: "Yes, within 5 km." }],
  policies: ["Orders over R$ 200 need a 50% deposit."],
});

export const catalogCalls: unknown[] = [];
export const toolset = new DeskToolset({
  ports: {
    catalogSearch: async (query) => {
      catalogCalls.push(query);
      return [{ id: "p1", title: "Sourdough", price: "R$ 18" }];
    },
  },
  leadFields: ["name", "email"],
  processes: [{ key: "quote", description: "Prepares a catering quote." }],
});

export const inbound = (id: string, text: string): DeskInbound => ({ id, text, at: new Date(0) });

/** A budget that records what it reserved, settled and released; `limit` calls, then refuses. */
export function ledger(limit = Number.POSITIVE_INFINITY) {
  const log = { requests: [] as ModelRequest[], settled: [] as Usage[], released: 0 };
  const reserve: ReserveStep = async (req) => {
    if (log.requests.length >= limit) return null;
    log.requests.push(req);
    return {
      settle: async (usage) => {
        log.settled.push(usage);
      },
      release: async () => {
        log.released++;
      },
    };
  };
  return { log, reserve };
}

/** A provider that plays back the given turns (or throws the given errors), one per call. */
export function scripted(...turns: (Extract<ModelEvent, { type: "turn" }> | Error)[]): ModelProvider {
  let i = 0;
  return {
    kind: "fake",
    async *stream() {
      const next = turns[Math.min(i++, turns.length - 1)];
      if (!next) throw new Error("no scripted turn");
      if (next instanceof Error) throw next;
      yield next;
    },
  };
}

export const usage = (input: number, output: number): Usage => ({
  inputTokens: input,
  cachedTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: output,
});
