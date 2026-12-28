import type { AgentAccess, ScopeGrant } from "@vanr/contract";

export type ConnLevel = "none" | "read" | "write";
export const CONN_LEVELS = ["none", "read", "write"] as const satisfies readonly ConnLevel[];
type AccessConnector = AgentAccess["connectors"][number];

const baseOf = (connection: Pick<AccessConnector, "connectionId" | "connector" | "custom">) =>
  connection.custom ? `custom:${connection.connectionId}` : connection.connector;

export function withLevel(
  grants: readonly ScopeGrant[],
  connection: Pick<AccessConnector, "connectionId" | "connector" | "custom">,
  level: ConnLevel,
): ScopeGrant[] {
  const rest = grants.filter((grant) => grant.connectionId !== connection.connectionId);
  if (level === "none") return rest;
  const base = baseOf(connection);
  const own = level === "read" ? [`${base}:read`] : [`${base}:read`, `${base}:write`];
  return [...rest, ...own.map((scope) => ({ connectionId: connection.connectionId, scope }))];
}

export function withBuiltin(grants: readonly ScopeGrant[], scope: string, on: boolean): ScopeGrant[] {
  const rest = grants.filter((grant) => !(grant.connectionId === "" && grant.scope === scope));
  return on ? [...rest, { connectionId: "", scope }] : rest;
}

export function everythingSpelledOut(access: AgentAccess): ScopeGrant[] {
  let grants: ScopeGrant[] = access.builtins.map((builtin) => ({ connectionId: "", scope: builtin.scope }));
  for (const connection of access.connectors) grants = withLevel(grants, connection, "write");
  const rule = (prefix: string) => (tool: string) => ({ connectionId: "", scope: `${prefix}:${tool}` });
  return [...grants, ...access.tools.allow.map(rule("tool")), ...access.tools.deny.map(rule("deny"))];
}
