// The sector a runner request runs for, checked here before it goes out. The runner partitions the agent's
// folders, browser, CLI state and secrets by this scope and opens only the secrets it allows, so the scope must be
// what the server decided, never a sector id taken as is from a request body, a tool's input or the model.
import type { SectorPolicy } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { MAX_SECTOR_FOLDERS, MAX_SECTOR_SECRETS, type SectorScope } from "@vanr/engine/runner-protocol";
import { and, type Column, eq, inArray, isNull } from "drizzle-orm";

declare const checked: unique symbol;

/**
 * A sector scope the server checked, for one agent on one runner, or for the sector itself (`agentId: null`, no
 * agent on the request). `RunnerHub.call` takes no other, and refuses it for another agent or runner; only
 * `authorizeSectorScope` and `authorizeSectorPrincipal` make one (and `removalSectorScope`, which opens nothing).
 */
export interface AuthorizedSectorScope {
  readonly frame: SectorScope;
  readonly agentId: string | null;
  readonly runnerId: string;
  /** Made by `removalSectorScope`: the hub sends it only with an op that takes something out (`REMOVAL_OPS`). */
  readonly removalOnly?: true;
  readonly [checked]: true;
}

export type SectorScopeRefusal =
  | "not_found"
  | "archived"
  | "paused"
  | "no_agent_grant"
  | "no_runner_grant"
  | "runner_gone"
  | "no_folder_grant"
  | "too_many_grants";

/** A `runner_folder` grant names the runner and one of its folders, as the person allowed it there. */
export const runnerFolderResource = (runnerId: string, path: string) => `${runnerId}:${path}`;

/**
 * The agent may work for the sector on the runner: the sector belongs to the workspace, is neither archived nor
 * paused, and has live `use` or `write` grants for the agent and for this runner (a `read` grant runs nothing).
 * Its folders are its live `use`/`write` `runner_folder` grants on this runner, and its secrets the ones its
 * policy's `secretAllowlist` names (none when the list is missing). A sector past the wire's caps gets no scope.
 */
export function authorizeSectorScope(
  db: Db,
  input: { workspaceId: string; sectorId: string; agentId: string; runnerId: string },
): Promise<{ ok: true; scope: AuthorizedSectorScope } | { ok: false; reason: SectorScopeRefusal }> {
  return authorize(db, input);
}

/**
 * The sector itself may work on the runner, with no agent (a process's `validate.run` and stagings, G11): the same
 * checks as `authorizeSectorScope` without the agent grant, and the runner must still be one of the workspace's
 * (neither revoked nor removed). With `folder`, that folder must be one of the sector's live `runner_folder` grants
 * on the runner. Read again before every call: a revoked grant, a paused or archived sector refuses the next one.
 */
export async function authorizeSectorPrincipal(
  db: Db,
  input: { workspaceId: string; sectorId: string; runnerId: string; folder?: string },
): Promise<{ ok: true; scope: AuthorizedSectorScope } | { ok: false; reason: SectorScopeRefusal }> {
  const { runners } = schema;
  const [runner] = await db
    .select({ id: runners.id })
    .from(runners)
    .where(
      and(
        eq(runners.id, input.runnerId),
        eq(runners.workspaceId, input.workspaceId),
        isNull(runners.revokedAt),
        isNull(runners.removedAt),
      ),
    );
  const res = await authorize(db, { ...input, agentId: null });
  if (!res.ok) return res;
  if (!runner) return { ok: false, reason: "runner_gone" };
  if (input.folder !== undefined && !res.scope.frame.folders.includes(input.folder))
    return { ok: false, reason: "no_folder_grant" };
  return res;
}

async function authorize(
  db: Db,
  input: { workspaceId: string; sectorId: string; agentId: string | null; runnerId: string },
): Promise<{ ok: true; scope: AuthorizedSectorScope } | { ok: false; reason: SectorScopeRefusal }> {
  const { sectors, sectorGrants } = schema;
  const [sector] = await db
    .select({ status: sectors.status, archivedAt: sectors.archivedAt, policy: sectors.policy })
    .from(sectors)
    .where(and(eq(sectors.id, input.sectorId), eq(sectors.workspaceId, input.workspaceId)));
  if (!sector) return { ok: false, reason: "not_found" };
  if (sector.archivedAt) return { ok: false, reason: "archived" };
  if (sector.status !== "active") return { ok: false, reason: "paused" };
  const grants = await db
    .select({ kind: sectorGrants.resourceKind, resourceId: sectorGrants.resourceId })
    .from(sectorGrants)
    .where(
      and(
        eq(sectorGrants.workspaceId, input.workspaceId),
        eq(sectorGrants.sectorId, input.sectorId),
        inArray(sectorGrants.resourceKind, ["agent", "runner", "runner_folder"]),
        inArray(sectorGrants.mode, ["use", "write"]),
        isNull(sectorGrants.revokedAt),
      ),
    );
  if (input.agentId !== null && !grants.some((g) => g.kind === "agent" && g.resourceId === input.agentId))
    return { ok: false, reason: "no_agent_grant" };
  if (!grants.some((g) => g.kind === "runner" && g.resourceId === input.runnerId))
    return { ok: false, reason: "no_runner_grant" };
  const prefix = runnerFolderResource(input.runnerId, "");
  const frame: SectorScope = {
    workspaceId: input.workspaceId,
    sectorId: input.sectorId,
    secretAllowlist: sector.policy.secretAllowlist ?? [],
    folders: grants
      .filter((g) => g.kind === "runner_folder" && g.resourceId.startsWith(prefix))
      .map((g) => g.resourceId.slice(prefix.length))
      .filter((path) => path.length > 0 && path.length <= 1024),
  };
  if (frame.folders.length > MAX_SECTOR_FOLDERS || frame.secretAllowlist.length > MAX_SECTOR_SECRETS)
    return { ok: false, reason: "too_many_grants" };
  const scope = { frame, agentId: input.agentId, runnerId: input.runnerId } as AuthorizedSectorScope;
  return { ok: true, scope };
}

/**
 * The rows of one scope in a runner table (`runner_secrets`, `secret_prompts`, `browser_interventions`,
 * `browser_log_entries`, `network_requests`): a sector's, or the agent's own outside any sector (`null`). A sector
 * never reads the agent's own rows, nor the agent's own the sector's.
 */
export const inScope = (column: Column, sectorId: string | null) =>
  sectorId === null ? isNull(column) : eq(column, sectorId);

/** The sector's local rules; a sector gone from the workspace has none (the runner request is refused anyway). */
export async function sectorPolicyOf(db: Db, workspaceId: string, sectorId: string): Promise<SectorPolicy> {
  const { sectors } = schema;
  const [row] = await db
    .select({ policy: sectors.policy })
    .from(sectors)
    .where(and(eq(sectors.id, sectorId), eq(sectors.workspaceId, workspaceId)));
  return row?.policy ?? {};
}

/**
 * A scope that can only take something out of the sector's partition on the runner (a secret from its vault, or,
 * with `agentId: null`, a staging the sector made): no folder and no secret to open. It skips the pause and grant
 * checks of `authorizeSectorScope` on purpose, so a paused sector, or one whose grants were revoked, can still
 * have a secret deleted or a staging discarded; the sector must still exist in the workspace.
 */
export async function removalSectorScope(
  db: Db,
  input: { workspaceId: string; sectorId: string; agentId: string | null; runnerId: string },
): Promise<AuthorizedSectorScope | null> {
  const { sectors, runners } = schema;
  const [sector] = await db
    .select({ id: sectors.id })
    .from(sectors)
    .where(and(eq(sectors.id, input.sectorId), eq(sectors.workspaceId, input.workspaceId)));
  if (!sector) return null;
  const [runner] = await db
    .select({ id: runners.id })
    .from(runners)
    .where(and(eq(runners.id, input.runnerId), eq(runners.workspaceId, input.workspaceId)));
  if (!runner) return null;
  const frame: SectorScope = {
    workspaceId: input.workspaceId,
    sectorId: input.sectorId,
    secretAllowlist: [],
    folders: [],
  };
  return {
    frame,
    agentId: input.agentId,
    runnerId: input.runnerId,
    removalOnly: true,
  } as AuthorizedSectorScope;
}
