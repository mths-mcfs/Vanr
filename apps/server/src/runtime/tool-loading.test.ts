import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type OpenDb, openDb, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import type { ToolSpec } from "@vanr/engine/models/types";
import { RUNNER_CODE_MODE_TOOL } from "../runners/agent-tools";
import { CODE_RUN_TOOL } from "./code-mode/tool";
import { AGENT_TOOLS } from "./content-tools";
import { type CoordinatorPorts, coordinatorTools } from "./coordinator";
import {
  DEFAULT_PINNED,
  DEFER_FROM_TOKENS,
  definitionTokens,
  PINNED_MAX,
  PRINCIPAL_CORE,
  PRINCIPAL_PINNED,
  pinnedTools,
  withLoading,
} from "./tool-loading";
import { toolSpecs } from "./tools";

function dummySpec(name: string, padChars = 500): ToolSpec {
  return {
    name,
    description: `${name}: ${"d".repeat(padChars)}`,
    inputSchema: { type: "object", properties: { q: { type: "string" } } },
  };
}

describe("tool-loading", () => {
  test("includes code_run in DEFAULT_PINNED and keeps code_run and runner_code_mode pinned above 3,000 tokens", async () => {
    expect(DEFAULT_PINNED).toContain(CODE_RUN_TOOL);

    // Build enough tools to exceed DEFER_FROM_TOKENS (3,000 tokens).
    const specs: ToolSpec[] = [
      dummySpec("search"),
      dummySpec(CODE_RUN_TOOL),
      dummySpec(RUNNER_CODE_MODE_TOOL),
      dummySpec("ask_user"),
      ...Array.from({ length: 30 }, (_, i) => dummySpec(`tool_${i}`, 600)),
    ];

    // Even when the agent's 30-day history fills all pinned slots with other tools, code_run and runner_code_mode stay pinned.
    const loaded = await withLoading(
      specs,
      ["tool_0", "tool_1", "tool_2", "tool_3", "tool_4", "tool_5", "tool_6"],
      DEFER_FROM_TOKENS,
    );

    const codeRun = loaded.find((s) => s.name === CODE_RUN_TOOL);
    const runnerCodeMode = loaded.find((s) => s.name === RUNNER_CODE_MODE_TOOL);
    const deferred = loaded.filter((s) => s.deferLoading);
    expect(codeRun?.deferLoading).toBeUndefined();
    expect(runnerCodeMode?.deferLoading).toBeUndefined();
    expect(deferred.length).toBeGreaterThan(15);
  });
});

// The ports are never called: only the tools' definitions matter here.
const unused = () => {
  throw new Error("not used");
};
const ports: CoordinatorPorts = {
  budget: { status: unused, check: unused },
  coverage: () => ({ coverage: unused }),
  launch: { launch: unused },
};

describe("pinned tools of the Principal Agent", () => {
  let opened: OpenDb;
  const workspaceId = newId("ws");
  const now = new Date("2026-12-08T12:00:00Z");
  beforeAll(async () => {
    opened = await openDb({ kind: "pglite", dataDir: null });
    await opened.db.insert(schema.workspaces).values({ id: workspaceId, name: "Bakery" });
  });
  afterAll(() => opened?.close());

  /** `n` gate decisions of `agentId` on each tool, a day ago. */
  async function used(agentId: string, tools: Record<string, number>) {
    const rows = Object.entries(tools).flatMap(([tool, n]) =>
      Array.from({ length: n }, () => ({
        id: newId("gdec"),
        workspaceId,
        agentId,
        tool,
        effect: "K0" as const,
        decision: "allow" as const,
        createdAt: new Date(now.getTime() - 86_400_000),
      })),
    );
    await opened.db.insert(schema.gateDecisions).values(rows);
  }

  /** The Principal Agent's real definitions: the common tools and every coordinator tool. */
  const principalSpecs = () => toolSpecs([...AGENT_TOOLS, ...coordinatorTools(ports)]);
  const kept = (specs: ToolSpec[]) => specs.filter((s) => !s.deferLoading).map((s) => s.name);

  test("without history, the control plane's core leads, then search and ask_user", async () => {
    const agentId = newId("agt");
    expect(PRINCIPAL_PINNED).toHaveLength(PINNED_MAX);
    expect(await pinnedTools(opened.db, agentId, now, { isPrimary: true })).toEqual(PRINCIPAL_PINNED);
    // Any other agent keeps the default list.
    expect(await pinnedTools(opened.db, agentId, now)).toEqual(DEFAULT_PINNED);
    expect(await pinnedTools(opened.db, agentId, now, { isPrimary: false })).toEqual(DEFAULT_PINNED);
  });

  test("history fills the slots after the core and never pushes it out", async () => {
    const agentId = newId("agt");
    await used(agentId, {
      get_process: 9,
      list_desk_bridges: 8,
      create_base: 7,
      remember: 6,
      search: 5,
      ask_user: 4,
    });
    const principal = await pinnedTools(opened.db, agentId, now, { isPrimary: true });
    expect(principal.slice(0, PINNED_MAX)).toEqual([...PRINCIPAL_CORE, "get_process", "list_desk_bridges"]);
    // The same history for an agent that isn't the Principal: the history alone, then the defaults.
    const other = await pinnedTools(opened.db, agentId, now, { isPrimary: false });
    expect(other.slice(0, PINNED_MAX)).toEqual([
      "get_process",
      "list_desk_bridges",
      "create_base",
      "remember",
      "search",
      "ask_user",
    ]);
  });

  test("over the limit, the Principal's core four stay loaded and the rest of the coordinator tools defer", async () => {
    const specs = principalSpecs();
    expect(await definitionTokens(specs)).toBeGreaterThan(DEFER_FROM_TOKENS);
    const agentId = newId("agt");
    // A month of heavy use of other tools, as on a busy workspace.
    await used(agentId, { get_process: 30, list_desk_bridges: 20, create_base: 10, promote_wiki_page: 9 });

    const principal = kept(
      await withLoading(specs, await pinnedTools(opened.db, agentId, now, { isPrimary: true })),
    );
    for (const name of PRINCIPAL_CORE) expect(principal).toContain(name);
    expect(principal).toContain(CODE_RUN_TOOL);
    expect(principal.filter((n) => n !== CODE_RUN_TOOL)).toHaveLength(PINNED_MAX);
    expect(principal).not.toContain("create_sector");
    expect(principal).not.toContain("simulate_process");

    // A fresh Principal Agent, with no decision on file yet: the same core, then search and ask_user.
    const fresh = kept(
      await withLoading(specs, await pinnedTools(opened.db, newId("agt"), now, { isPrimary: true })),
    );
    expect(new Set(fresh)).toEqual(new Set([...PRINCIPAL_PINNED, CODE_RUN_TOOL]));

    // Any other agent with the same tools keeps the old rule: the core defers.
    const other = kept(await withLoading(specs, await pinnedTools(opened.db, agentId, now)));
    for (const name of PRINCIPAL_CORE) expect(other).not.toContain(name);
  });
});
