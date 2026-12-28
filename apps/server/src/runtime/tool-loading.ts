// Defers non-pinned tools above DEFER_FROM_TOKENS; Principal Agent reserves core slots.
import type { Db } from "@vanr/engine/db";
import { schema } from "@vanr/engine/db";
import { COMPUTER_TOOLSET } from "@vanr/engine/models/computer";
import { estimateTokens, wireTool } from "@vanr/engine/models/tool-tokens";
import type { ToolSpec } from "@vanr/engine/models/types";
import { and, count, desc, eq, gte } from "drizzle-orm";
import { RUNNER_CODE_MODE_TOOL } from "../runners/agent-tools";
import { CODE_RUN_TOOL } from "./code-mode/tool";

const { gateDecisions } = schema;

export const DEFER_FROM_TOKENS = 3_000;
export const PINNED_MAX = 6;
export const DEFAULT_PINNED = ["search", CODE_RUN_TOOL, "ask_user", "remember", "post_message", "use_skill"];
export const PRINCIPAL_CORE = [
  "list_sectors_status",
  "list_decisions",
  "create_process_draft",
  "summarize_sector_activity",
];
export const PRINCIPAL_PINNED = [...PRINCIPAL_CORE, "search", "ask_user"];
const WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export async function pinnedTools(
  db: Db,
  agentId: string,
  now: Date,
  opts: { isPrimary?: boolean } = {},
): Promise<string[]> {
  const rows = await db
    .select({ tool: gateDecisions.tool, n: count() })
    .from(gateDecisions)
    .where(
      and(
        eq(gateDecisions.agentId, agentId),
        gte(gateDecisions.createdAt, new Date(now.getTime() - WINDOW_MS)),
      ),
    )
    .groupBy(gateDecisions.tool)
    .orderBy(desc(count()), gateDecisions.tool)
    .limit(PINNED_MAX);
  const used = rows.map((r) => r.tool);
  if (opts.isPrimary) return [...new Set([...PRINCIPAL_CORE, ...used, ...PRINCIPAL_PINNED])];
  return [...new Set([...used, ...DEFAULT_PINNED])];
}

export const definitionTokens = (specs: readonly ToolSpec[]) =>
  estimateTokens(JSON.stringify(specs.map(wireTool)));

export async function withLoading(
  specs: readonly ToolSpec[],
  pinned: readonly string[],
  minTokens = DEFER_FROM_TOKENS,
): Promise<ToolSpec[]> {
  if ((await definitionTokens(specs)) < minTokens) return [...specs];
  const names = new Set(specs.map((s) => s.name));
  const fixed = new Set(pinned.filter((p) => names.has(p)).slice(0, PINNED_MAX));
  // Keep computer toolset, `code_run`, and `runner_code_mode` un-deferred.
  return specs.map((s) =>
    fixed.has(s.name) ||
    s.name === CODE_RUN_TOOL ||
    s.name === RUNNER_CODE_MODE_TOOL ||
    s.builtin === COMPUTER_TOOLSET
      ? s
      : { ...s, deferLoading: true },
  );
}
