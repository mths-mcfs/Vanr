// Tokens of the tool definitions: what goes over the wire to the API and how much it weighs in the
// prompt. The measurement uses the fake provider, which counts the way the API does: a deferred tool
// (`defer_loading`) stays out of the prompt until search finds it; the search tool is always in.
//
// The weight is counted with OpenAI's o200k tokenizer. Claude's and Gemini's are not public: for them it is an
// estimate, and the real number comes from the API's `count_tokens`, which needs a key.
import type { ModelMessage, ToolSpec } from "./types";

/** Anthropic's tool search tool (BM25: a natural-language query). Never deferred. */
export const TOOL_SEARCH_TOOL = {
  type: "tool_search_tool_bm25_20251119",
  name: "tool_search_tool_bm25",
} as const;

/** The definition as the Anthropic provider sends it. */
export function wireTool(t: ToolSpec): Record<string, unknown> {
  return {
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema,
    ...(t.deferLoading ? { defer_loading: true } : {}),
  };
}

/** Characters the tokenizer reads: a repetitive text costs it milliseconds per thousand, on the event loop. */
const COUNTED_CHARS = 50_000;

/** Tokens of a text. Past `COUNTED_CHARS`, the rest weighs as the part that was counted. */
export async function estimateTokens(text: string): Promise<number> {
  // Loaded on first use: its vocabulary takes about a second and 100 MB.
  const { countTokens } = await import("gpt-tokenizer/encoding/o200k_base");
  // A marker such as <|endoftext|> inside a tool's description is plain text here, not an error.
  const counted = countTokens(text.slice(0, COUNTED_CHARS), { disallowedSpecial: new Set() });
  return text.length <= COUNTED_CHARS ? counted : Math.ceil((counted * text.length) / COUNTED_CHARS);
}

/** Tool names the model has already called in the history (search has already loaded the definition). */
export function usedTools(messages: readonly ModelMessage[]): Set<string> {
  const out = new Set<string>();
  for (const m of messages) for (const c of m.content) if (c.type === "tool_use") out.add(c.name);
  return out;
}

/**
 * What the definitions take up in the prompt of a call: the loaded ones (not deferred, or already found)
 * and, when any is deferred, the search tool.
 */
export function toolPromptChars(tools: readonly ToolSpec[], loaded: ReadonlySet<string>): number {
  const inPrompt = tools.filter((t) => !t.deferLoading || loaded.has(t.name)).map(wireTool);
  const search = tools.some((t) => t.deferLoading) ? [TOOL_SEARCH_TOOL] : [];
  return JSON.stringify([...inPrompt, ...search]).length;
}
