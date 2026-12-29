// Action credential policy: external actions use the agent's own or workspace credential (sector-granted
// workspace accounts take priority in sector work; other agents' accounts never enter). The requester's
// credential is never used except for the runner's environment plan; requester stays audit-only.
// Two-level permissions: workspace grants read/write; channel rules can only restrict (never widen).
import type { ChannelAccessLevel, ChannelAccessRule } from "@vanr/contract";

/** Whose credential the action uses. */
type CredentialOwner = "agent" | "workspace" | "requester";

/** Concrete credential recorded in the audit trail. */
export interface CredentialRef {
  kind: "connection" | "mailbox" | "database" | "environment_plan";
  /** Id of the connection, mail account, database, or environment. */
  id: string;
  owner: CredentialOwner;
  /** Display name (e.g. "Acme's Linear"). */
  label: string;
}

/** Actor, audit requester, and selected credential for gate decisions and approval cards. */
interface ActionCredential {
  actorAgentId: string;
  /** Person who started the run; null for a routine. Audit only: it never picks the credential. */
  actingFor: string | null;
  credential: CredentialRef | null;
}

/** Channel restriction: `off` denies, `read` caps at read-only, `approval` requires approval on writes. */
type ChannelLevel = ChannelAccessLevel;
type WorkspaceLevel = "read" | "write";

/** Channel rule targeting one connection or `*` for all of the agent's connections. */
export type ChannelRule = ChannelAccessRule;

export const ALL_CONNECTIONS = "*";

const RANK: Record<ChannelLevel, number> = { off: 0, read: 1, approval: 2 };

/** Applies the strictest channel rule across `*` and any connection of the same service; channel never widens workspace level. */
export function effectiveLevel(
  workspace: WorkspaceLevel | null,
  rules: readonly ChannelRule[],
  channelId: string,
  serviceConnectionIds: readonly string[],
): { level: WorkspaceLevel; ask: boolean } | null {
  if (!workspace) return null;
  let strictest: ChannelLevel | null = null;
  for (const r of rules) {
    if (r.channelId !== channelId) continue;
    if (r.connectionId !== ALL_CONNECTIONS && !serviceConnectionIds.includes(r.connectionId)) continue;
    if (strictest === null || RANK[r.level] < RANK[strictest]) strictest = r.level;
  }
  if (strictest === "off") return null;
  if (strictest === "read") return { level: "read", ask: false };
  return { level: workspace, ask: strictest === "approval" };
}

interface CredentialCandidate {
  id: string;
  key: string;
  agentId: string | null;
}

/** An agent's own account hides the workspace account for that service. */
export function credentialsFor<C extends CredentialCandidate>(
  candidates: readonly C[],
  agentId: string,
): C[] {
  const own = new Set(candidates.filter((c) => c.agentId === agentId).map((c) => c.key));
  return candidates.filter((c) => (c.agentId === null ? !own.has(c.key) : c.agentId === agentId));
}

export type CredentialTier = "sector" | "agent" | "workspace";

const TIER_RANK: Record<CredentialTier, number> = { sector: 0, agent: 1, workspace: 2 };

interface TieredCandidate {
  id: string;
  agentId: string | null;
  sectorGranted: boolean;
}

/** Priority: sector grant > agent own > workspace; never falls back to a less specific identity. */
export function rankCredentials<C extends TieredCandidate>(
  candidates: readonly C[],
  who: { agentId: string | null; sectorId: string | null },
): (C & { tier: CredentialTier })[] {
  const tiered: (C & { tier: CredentialTier })[] = [];
  for (const c of candidates) {
    if (c.agentId !== null) {
      if (who.agentId !== null && c.agentId === who.agentId) tiered.push({ ...c, tier: "agent" });
      continue;
    }
    tiered.push({ ...c, tier: who.sectorId !== null && c.sectorGranted ? "sector" : "workspace" });
  }
  const best = Math.min(...tiered.map((c) => TIER_RANK[c.tier]));
  return tiered.filter((c) => TIER_RANK[c.tier] === best);
}

/** Rejects requester credentials outside the environment plan. */
export function actionCredential(input: {
  agentId: string;
  requesterId: string | null;
  credential: CredentialRef | null;
}): ActionCredential {
  const c = input.credential;
  if (c?.owner === "requester" && c.kind !== "environment_plan")
    throw new Error(`An agent action can't use the requester's credential (${c.kind})`);
  return { actorAgentId: input.agentId, actingFor: input.requesterId, credential: c };
}

export function serviceKey(conn: { connector: string; custom: boolean; serverUrl: string | null }): string {
  if (!conn.custom) return conn.connector;
  return `custom:${(conn.serverUrl ?? "").replace(/\/+$/, "").toLowerCase()}`;
}
