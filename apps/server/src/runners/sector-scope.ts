// The sector a runner request runs for, checked here before it goes out. The runner partitions the agent's
// folders, browser, CLI state and secrets by this scope and opens only the secrets it allows, so the scope must be
// what the server decided, never a sector id taken as is from a request body, a tool's input or the model.
import { type Db, schema } from "@vanr/engine/db";
import type { SectorScope } from "@vanr/engine/runner-protocol";
import { and, eq, inArray, isNull } from "drizzle-orm";

declare const checked: unique symbol;

/** A sector scope the server checked. `RunnerHub.call` takes no other; only `authorizeSectorScope` makes one. */
export interface AuthorizedSectorScope {
  readonly frame: SectorScope;
  readonly [checked]: true;
}

export type SectorScopeRefusal = "not_found" | "archived" | "paused" | "no_runner_grant";

/** A `runner_folder` grant names the runner and one of its folders, as the person allowed it there. */
export const runnerFolderResource = (runnerId: string, path: string) => `${runnerId}:${path}`;

/**
 * The sector may use the runner: it belongs to the workspace, is neither archived nor paused, and has a live
 * `runner` grant for this runner. Its folders are its live `runner_folder` grants on this runner, and its secrets
 * the ones its policy's `secretAllowlist` names (none when the list is missing).
 */
export async function authorizeSectorScope(
  db: Db,
  input: { workspaceId: string; sectorId: string; runnerId: string },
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
        inArray(sectorGrants.resourceKind, ["runner", "runner_folder"]),
        isNull(sectorGrants.revokedAt),
      ),
    );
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
      .filter((path) => path.length > 0),
  };
  return { ok: true, scope: { frame } as AuthorizedSectorScope };
}
