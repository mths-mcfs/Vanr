// The sector a runner request runs for, checked here before it goes out. The runner partitions the agent's
// folders, browser, CLI state and secrets by this scope and opens only the secrets it allows, so the scope must be
// what the server decided, never a sector id taken as is from a request body, a tool's input or the model.
import { type Db, schema } from "@vanr/engine/db";
import { MAX_SECTOR_FOLDERS, MAX_SECTOR_SECRETS, type SectorScope } from "@vanr/engine/runner-protocol";
import { and, eq, inArray, isNull } from "drizzle-orm";

declare const checked: unique symbol;

/**
 * A sector scope the server checked, for one agent on one runner. `RunnerHub.call` takes no other, and refuses it
 * for another agent or runner; only `authorizeSectorScope` makes one.
 */
export interface AuthorizedSectorScope {
  readonly frame: SectorScope;
  readonly agentId: string;
  readonly runnerId: string;
  readonly [checked]: true;
}

export type SectorScopeRefusal =
  | "not_found"
  | "archived"
  | "paused"
  | "no_agent_grant"
  | "no_runner_grant"
  | "too_many_grants";

/** A `runner_folder` grant names the runner and one of its folders, as the person allowed it there. */
export const runnerFolderResource = (runnerId: string, path: string) => `${runnerId}:${path}`;

/**
 * The agent may work for the sector on the runner: the sector belongs to the workspace, is neither archived nor
 * paused, and has live `use` or `write` grants for the agent and for this runner (a `read` grant runs nothing).
 * Its folders are its live `use`/`write` `runner_folder` grants on this runner, and its secrets the ones its
 * policy's `secretAllowlist` names (none when the list is missing). A sector past the wire's caps gets no scope.
 */
export async function authorizeSectorScope(
  db: Db,
  input: { workspaceId: string; sectorId: string; agentId: string; runnerId: string },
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
  if (!grants.some((g) => g.kind === "agent" && g.resourceId === input.agentId))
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
