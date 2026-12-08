// When the agent's commands and file writes wait for a person, apart from the sandbox. The rule is pure
// (`@vanr/engine/command-policy`); here live the database reads and the verdict's translation into the tool's
// plan: a recognized delete goes up to K3 (a person, no "remember" and no model reviewer), the rest that asks becomes
// `policy: "ask"`, and a deny refuses before the gate.
import {
  COMMAND_APPROVAL_MODES,
  COMMAND_RULE_ACTIONS,
  COMMAND_RULE_KINDS,
  COMMAND_RULES_MAX,
  type CommandApprovalMode,
  type CommandRule,
} from "@vanr/contract";
import type { ApprovalPolicy, AskWhy, Verdict } from "@vanr/engine/command-policy";
import { schema } from "@vanr/engine/db";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { AppDeps } from "../context";
import { sectorPolicyOf } from "./sector-scope";

const { agentCommandPolicies, sandboxPolicies } = schema;

export const commandPolicyInput = z.object({
  mode: z.enum(COMMAND_APPROVAL_MODES),
  rules: z
    .array(
      z.object({
        kind: z.enum(COMMAND_RULE_KINDS),
        prefix: z
          .string()
          .trim()
          .min(1)
          .max(300)
          .refine((s) => !/[\n\r\0]/.test(s), "One line"),
        action: z.enum(COMMAND_RULE_ACTIONS),
      }),
    )
    .max(COMMAND_RULES_MAX),
});

interface StoredPolicy {
  mode: CommandApprovalMode;
  rules: CommandRule[];
  updatedBy: string | null;
  updatedAt: Date | null;
}

export async function storedPolicy(deps: Pick<AppDeps, "db">, agentId: string): Promise<StoredPolicy> {
  const [row] = await deps.db
    .select()
    .from(agentCommandPolicies)
    .where(eq(agentCommandPolicies.agentId, agentId));
  // A mode no longer offered (a stored `skip`) reads as `auto`, the default: it still asks for deletes and, on a
  // runner without a sandbox, for every command.
  const mode: CommandApprovalMode = row?.mode === "manual" ? "manual" : "auto";
  return row
    ? { mode, rules: row.rules, updatedBy: row.updatedBy, updatedAt: row.updatedAt }
    : { mode, rules: [], updatedBy: null, updatedAt: null };
}

/** A workspace that requires approval for every command (Settings › Runners) puts every agent in manual. */
export async function workspaceRequiresApproval(
  deps: Pick<AppDeps, "db">,
  workspaceId: string,
): Promise<boolean> {
  const [s] = await deps.db
    .select({ requireApproval: sandboxPolicies.requireApproval })
    .from(sandboxPolicies)
    .where(eq(sandboxPolicies.workspaceId, workspaceId));
  return !!s?.requireApproval;
}

/**
 * The policy that holds now where the agent works (`sandboxed`: its runner's sandbox, or the cloud machine). In a
 * sector, the sector's own rules (`policy.commands`; missing means `auto` with no rule), never the agent's; outside
 * a sector, the agent's.
 */
export async function approvalPolicyFor(
  deps: Pick<AppDeps, "db">,
  scope: { workspaceId: string; agentId: string; sectorId: string | null },
  sandboxed: boolean,
): Promise<ApprovalPolicy> {
  const { workspaceId, agentId, sectorId } = scope;
  const stored =
    sectorId === null
      ? await storedPolicy(deps, agentId)
      : ((await sectorPolicyOf(deps.db, workspaceId, sectorId)).commands ?? { mode: "auto", rules: [] });
  // The workspace's requirement is every command waits for a person: the agent's "allow" rules don't lift it.
  if (await workspaceRequiresApproval(deps, workspaceId))
    return { mode: "manual", rules: stored.rules.filter((r) => r.action !== "allow"), sandboxed };
  return { mode: stored.mode, rules: stored.rules, sandboxed };
}

/** What the approval card shows about why the policy asked (the screen translates it). */
interface PolicyAsk {
  why: AskWhy[];
  deletes: string[];
  opaque: string[];
}

/** Refused by a "deny" rule: the model reads this and doesn't try again the same way. */
export const deniedText = (v: Verdict & { kind: "deny" }) =>
  v.unread
    ? `Not run: part of this command can't be read without running it (${v.unread.join(", ")}), so it can't be checked against the rules on your environment. Write it plainly: the program by name, no wrapper options it doesn't need, smaller commands.`
    : v.rule.kind === "command"
      ? `Not run: a rule on your environment refuses commands that start with "${v.rule.prefix}". Do not try another way to do the same thing; tell the person if it is needed.`
      : `Not written: a rule on your environment refuses writing under "${v.rule.prefix}". Tell the person if it is needed.`;

/** The verdict in the tool's plan: K3 for deleting, `ask` for the rest that asks, nothing to run. */
export function planFields(v: Verdict & { kind: "ask" | "run" }): {
  effect?: "K3";
  policy?: "ask";
  ask: PolicyAsk | null;
} {
  if (v.kind === "run") return { ask: null };
  const ask = { why: v.why, deletes: v.deletes, opaque: v.opaque };
  return v.why.includes("delete") ? { effect: "K3", ask } : { policy: "ask", ask };
}
