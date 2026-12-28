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
  // Legacy `skip` mode maps to `auto`.
  const mode: CommandApprovalMode = row?.mode === "manual" ? "manual" : "auto";
  return row
    ? { mode, rules: row.rules, updatedBy: row.updatedBy, updatedAt: row.updatedAt }
    : { mode, rules: [], updatedBy: null, updatedAt: null };
}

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

/** Effective command policy: sector rules in a sector (`auto` default), agent rules otherwise. */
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
  if (await workspaceRequiresApproval(deps, workspaceId))
    return { mode: "manual", rules: stored.rules.filter((r) => r.action !== "allow"), sandboxed };
  return { mode: stored.mode, rules: stored.rules, sandboxed };
}

interface PolicyAsk {
  why: AskWhy[];
  deletes: string[];
  opaque: string[];
}

export const deniedText = (v: Verdict & { kind: "deny" }) =>
  v.unread
    ? `Not run: part of this command can't be read without running it (${v.unread.join(", ")}), so it can't be checked against the rules on your environment. Write it plainly: the program by name, no wrapper options it doesn't need, smaller commands.`
    : v.rule.kind === "command"
      ? `Not run: a rule on your environment refuses commands that start with "${v.rule.prefix}". Do not try another way to do the same thing; tell the person if it is needed.`
      : `Not written: a rule on your environment refuses writing under "${v.rule.prefix}". Tell the person if it is needed.`;

export function planFields(v: Verdict & { kind: "ask" | "run" }): {
  effect?: "K3";
  policy?: "ask";
  ask: PolicyAsk | null;
} {
  if (v.kind === "run") return { ask: null };
  const ask = { why: v.why, deletes: v.deletes, opaque: v.opaque };
  return v.why.includes("delete") ? { effect: "K3", ask } : { policy: "ask", ask };
}
