import type { ModelMessage, ToolSpec } from "./types";

export const TOOL_SEARCH_TOOL = {
  type: "tool_search_tool_bm25_20251119",
  name: "tool_search_tool_bm25",
} as const;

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

export async function estimateTokens(text: string): Promise<number> {
  // Loaded on first use: its vocabulary takes about a second and 100 MB.
  const { countTokens } = await import("gpt-tokenizer/encoding/o200k_base");
  // A marker such as <|endoftext|> inside a tool's description is plain text here, not an error.
  const counted = countTokens(text.slice(0, COUNTED_CHARS), { disallowedSpecial: new Set() });
  return text.length <= COUNTED_CHARS ? counted : Math.ceil((counted * text.length) / COUNTED_CHARS);
}

export function usedTools(messages: readonly ModelMessage[]): Set<string> {
  const out = new Set<string>();
  for (const m of messages) for (const c of m.content) if (c.type === "tool_use") out.add(c.name);
  return out;
}

export function toolPromptChars(tools: readonly ToolSpec[], loaded: ReadonlySet<string>): number {
  const inPrompt = tools.filter((t) => !t.deferLoading || loaded.has(t.name)).map(wireTool);
  const search = tools.some((t) => t.deferLoading) ? [TOOL_SEARCH_TOOL] : [];
  return JSON.stringify([...inPrompt, ...search]).length;
}
