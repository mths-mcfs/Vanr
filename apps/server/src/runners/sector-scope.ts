// Server-derived sector scopes for runner requests; never construct from untrusted input or model arguments.
import type { ExecutionPurpose, SectorPolicy } from "@vanr/contract";
import { MAX_SECTOR_FOLDERS, MAX_SECTOR_SECRETS, type SectorScope } from "@vanr/core/runner-protocol";
import { type Db, schema } from "@vanr/engine/db";
import { and, type Column, eq, inArray, isNull } from "drizzle-orm";
import { type AiAccountAccessRefusal, canUseAiExecutionAccount } from "./ai-accounts";

declare const checked: unique symbol;

/** Verified scope bound to one agent+runner (or sector principal with `agentId: null`); required by `RunnerHub.call`. */
export interface AuthorizedSectorScope {
  readonly frame: SectorScope;
  readonly agentId: string | null;
  readonly runnerId: string;
  readonly removalOnly?: true;
  readonly [checked]: true;
}

export type SectorScopeRefusal =
  | "not_found"
  | "archived"
  | "paused"
  | "no_runner_grant"
  | "runner_gone"
  | "no_folder_grant"
  | "too_many_grants";

export const runnerFolderResource = (runnerId: string, path: string) => `${runnerId}:${path}`;

/** Authorizes an agent to act for a live, unpaused sector with a `use`/`write` runner grant; folders and secret allowlists come from live grants and policy. */
export function authorizeSectorScope(
  db: Db,
  input: { workspaceId: string; sectorId: string; agentId: string; runnerId: string },
): Promise<{ ok: true; scope: AuthorizedSectorScope } | { ok: false; reason: SectorScopeRefusal }> {
  return authorize(db, input);
}

/** Authorizes a sector itself (no agent) for process validation/stagings; rechecked before every call against live runner and folder grants. */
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

export async function authorizeSectorInferenceScope(
  db: Db,
  input: {
    workspaceId: string;
    sectorId: string;
    runnerId: string;
    accountId?: string | null;
    purpose?: ExecutionPurpose;
    actorUserId?: string | null;
  },
): Promise<
  | { ok: true; scope: AuthorizedSectorScope }
  | { ok: false; reason: SectorScopeRefusal | AiAccountAccessRefusal }
> {
  if (!input.accountId) {
    return authorizeSectorPrincipal(db, {
      workspaceId: input.workspaceId,
      sectorId: input.sectorId,
      runnerId: input.runnerId,
    });
  }
  const { runners, sectors } = schema;
  const [sector] = await db
    .select({ status: sectors.status, archivedAt: sectors.archivedAt })
    .from(sectors)
    .where(and(eq(sectors.id, input.sectorId), eq(sectors.workspaceId, input.workspaceId)));
  if (!sector) return { ok: false, reason: "not_found" };
  if (sector.archivedAt) return { ok: false, reason: "archived" };
  if (sector.status !== "active") return { ok: false, reason: "paused" };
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
  if (!runner) return { ok: false, reason: "runner_gone" };
  const access = await canUseAiExecutionAccount(db, {
    workspaceId: input.workspaceId,
    accountId: input.accountId,
    purpose: input.purpose ?? "sector",
    sectorId: input.sectorId,
    actorUserId: input.actorUserId ?? null,
  });
  if (!access.ok) return { ok: false, reason: access.reason };
  if (access.account.kind !== "runner_harness" || access.account.runnerId !== input.runnerId)
    return { ok: false, reason: "no_runner_grant" };
  const frame: SectorScope = {
    workspaceId: input.workspaceId,
    sectorId: input.sectorId,
    secretAllowlist: [],
    folders: [],
  };
  return {
    ok: true,
    scope: { frame, agentId: null, runnerId: input.runnerId } as AuthorizedSectorScope,
  };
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
        inArray(sectorGrants.resourceKind, ["runner", "runner_folder"]),
        inArray(sectorGrants.mode, ["use", "write"]),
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
      .filter((path) => path.length > 0 && path.length <= 1024),
  };
  if (frame.folders.length > MAX_SECTOR_FOLDERS || frame.secretAllowlist.length > MAX_SECTOR_SECRETS)
    return { ok: false, reason: "too_many_grants" };
  const scope = { frame, agentId: input.agentId, runnerId: input.runnerId } as AuthorizedSectorScope;
  return { ok: true, scope };
}

/** Partitions runner table rows by sectorId or null (agent's own scope). */
export const inScope = (column: Column, sectorId: string | null) =>
  sectorId === null ? isNull(column) : eq(column, sectorId);

export async function sectorPolicyOf(db: Db, workspaceId: string, sectorId: string): Promise<SectorPolicy> {
  const { sectors } = schema;
  const [row] = await db
    .select({ policy: sectors.policy })
    .from(sectors)
    .where(and(eq(sectors.id, sectorId), eq(sectors.workspaceId, workspaceId)));
  return row?.policy ?? {};
}

/** Removal-only scope (secret delete / staging discard): skips pause and grant checks so paused or revoked sectors can still clean up. */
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
