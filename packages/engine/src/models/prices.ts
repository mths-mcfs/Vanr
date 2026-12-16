// Price table versioned by date (USD per million tokens). A new price comes in as a new row with the date
// it takes effect; the old row stays, and the ledger keeps the version used for each call, so the past
// can be recomputed. Reference: Anthropic's pricing page (October 2026).
//
// Cache: a 5 min write = 1.25x the input, a 1 h write = 2x; a read = `cacheRead`. Batch: half. Fast mode
// (Opus 5.5): 2x. US-only inference (`inference_geo: us`): 1.1x.
//
// Non-Anthropic models are priced by the list bundled in `@pydantic/genai-prices` when present, or by dated rows
// in `PRICE_TABLE` above. A model in neither has no price, and a call on it is refused (usage.ts).
import { calcPrice, type ModelPrice } from "@pydantic/genai-prices";
import type { CustomModelSpec } from "@vanr/contract";
import { type DatedPrice, datedPriceBook, type Price, type PriceBook, type TokenPrice } from "../usage";

const tokens = (input: number, output: number, cacheRead: number): TokenPrice => ({
  input,
  output,
  cacheRead,
  cacheWrite5m: input * 1.25,
  cacheWrite1h: input * 2,
});

/** Date of the first version: applies to every call before the next row of the same model. */
const FIRST = "2026-01-01";

export const PRICE_TABLE: readonly DatedPrice[] = [
  {
    model: "claude-haiku-5-5",
    from: FIRST,
    price: {
      ...tokens(0.1, 0.5, 0.01),
      longPrompt: { above: 100_000, price: tokens(0.5, 2.5, 0.05) },
      usGeo: 1.1,
    },
  },
  { model: "claude-sonnet-5-5", from: FIRST, price: { ...tokens(2, 10, 0.1), usGeo: 1.1 } },
  { model: "claude-opus-5-5", from: FIRST, price: { ...tokens(4, 20, 0.2), fast: 2, usGeo: 1.1 } },
  { model: "mercury-2", from: FIRST, price: tokens(0.25, 0.75, 0.025) },
  { model: "mercury-2.5", from: FIRST, price: tokens(0.2, 0.75, 0.02) },
  { model: "mercury-3", from: FIRST, price: tokens(0.1, 0.35, 0.01) },
  {
    model: "muse-ember-1.0",
    from: FIRST,
    price: {
      ...tokens(0.1, 0.5, 0.004),
      longPrompt: { above: 200_000, price: tokens(0.3, 1.5, 0.012) },
    },
  },
  // Search embeddings (Voyage): input only. https://www.mongodb.com/docs/voyageai/management/billing/
  { model: "voyage-4", from: FIRST, price: tokens(0.06, 0, 0) },
  // The offline embedder of dev and tests costs nothing.
  { model: "fake-embed", from: FIRST, price: tokens(0, 0, 0) },
];

/** The installed version of the list: goes to the ledger with the model, to recompute a call. */
export const PRICE_LIST = "genai-prices-0.2.5";
const LISTED_PROVIDERS = [
  "openai",
  "google",
  "openrouter",
  "x-ai",
  "deepseek",
  "mistral",
  "moonshotai",
  "meta",
];

/**
 * The list's price in the ledger's shape. Cache tokens with no price of their own are charged as input. Null when the
 * input or the output has no price (a free model is not billable here), or when it has more tiers than the ledger's one.
 */
function listedPrice(list: ModelPrice): Omit<Price, "version"> | null {
  const starts = new Set<number>();
  const rate = (key: string, long: boolean): number | null => {
    const value = list[key];
    if (value === undefined || typeof value === "number") return value || null;
    for (const tier of value.tiers) starts.add(tier.start);
    return long ? (value.tiers[0]?.price ?? value.base) : value.base;
  };
  const at = (long: boolean): TokenPrice | null => {
    const input = rate("input_mtok", long);
    const output = rate("output_mtok", long);
    if (input === null || output === null) return null;
    const cacheWrite = rate("cache_write_mtok", long) ?? input;
    return {
      input,
      output,
      cacheRead: rate("cache_read_mtok", long) ?? input,
      cacheWrite5m: cacheWrite,
      cacheWrite1h: cacheWrite,
    };
  };
  const base = at(false);
  const long = at(true);
  if (!base || !long || starts.size > 1) return null;
  const [above] = starts;
  return above === undefined ? base : { ...base, longPrompt: { above, price: long } };
}

const table = datedPriceBook(PRICE_TABLE);
const DEEPSEEK_OFF_PEAK_MODELS = new Set(["deepseek-flash", "deepseek-v4-pro"]);
const BEIJING_OFFSET_MS = 8 * 3_600_000;

/** DeepSeek charges off-peak rates on Beijing weekends (UTC+8); genai-prices only models time-of-day. */
function listedTimestamp(providerId: string, model: string, at: Date): Date {
  if (providerId !== "deepseek" || !DEEPSEEK_OFF_PEAK_MODELS.has(model)) return at;
  const beijingDay = new Date(at.getTime() + BEIJING_OFFSET_MS).getUTCDay();
  if (beijingDay !== 0 && beijingDay !== 6) return at;
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate(), 13));
}

export const PRICES: PriceBook = {
  at(model, at) {
    const own = table.at(model, at);
    if (own) return own;
    for (const providerId of LISTED_PROVIDERS) {
      const hit = calcPrice({}, model, { providerId, timestamp: listedTimestamp(providerId, model, at) });
      // The list also matches by pattern and falls back to other providers: only the very model counts.
      if (hit?.model.id !== model || hit.provider.id !== providerId) continue;
      const price = listedPrice(hit.model_price);
      return price && { ...price, version: `${model}@${PRICE_LIST}` };
    }
    return null;
  },
};

/**
 * Credential-scoped price book for a custom OpenAI-compatible provider.
 * Uses only the credential's declared rates (defaulting to $0), never falling back to catalog prices.
 */
export function customPriceBook(models: readonly CustomModelSpec[]): PriceBook {
  const byId = new Map<string, Price>();
  for (const m of models) {
    const input = m.inputPricePerMillion ?? 0;
    const output = m.outputPricePerMillion ?? 0;
    byId.set(m.id, {
      input,
      output,
      cacheRead: input,
      cacheWrite5m: input,
      cacheWrite1h: input,
      version: `${m.id}@custom`,
    });
  }
  return {
    at(model) {
      return byId.get(model) ?? null;
    },
  };
}
