import { type Db, schema } from "@vanr/engine/db";
import { and, asc, eq, gte, inArray, ne, notInArray, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import type { DeskTurnHooks } from "../integrations/desk-compiler";

const {
  deskCredentialHealth,
  deskTurns,
  externalBridges: bridges,
  externalConversations: convs,
  externalMessages: msgs,
} = schema;

type BridgeRow = typeof bridges.$inferSelect;

const ACTIVE_STATUSES = ["pending", "running", "waiting_provider", "waiting_config"] as const;

export async function hasHealthyCredentialShareLockInTx(
  tx: Db,
  workspaceId: string,
  blockedCredentialKeys: readonly string[],
): Promise<boolean> {
  const rows = await tx
    .select({ state: deskCredentialHealth.state })
    .from(deskCredentialHealth)
    .where(
      and(
        eq(deskCredentialHealth.workspaceId, workspaceId),
        inArray(deskCredentialHealth.credentialKey, [...blockedCredentialKeys]),
      ),
    )
    .orderBy(asc(deskCredentialHealth.credentialKey))
    .for("share");
  return rows.some((r) => r.state === "healthy");
}

export async function hasHumanReplySinceInTx(
  tx: Db,
  workspaceId: string,
  conversationId: string,
  since: Date,
): Promise<boolean> {
  const [row] = await tx
    .select({ id: msgs.id })
    .from(msgs)
    .where(
      and(
        eq(msgs.workspaceId, workspaceId),
        eq(msgs.conversationId, conversationId),
        eq(msgs.direction, "outbound"),
        eq(msgs.senderType, "person"),
        notInArray(msgs.deliveryStatus, ["failed", "revoked"]),
        gte(msgs.createdAt, since),
      ),
    )
    .limit(1);
  return row !== undefined;
}

export async function cancelConversationTurnsInTx(
  tx: Db,
  workspaceId: string,
  conversationId: string,
  reason: string,
): Promise<number> {
  await tx
    .update(convs)
    .set({
      automationGeneration: sql`${convs.automationGeneration} + 1`,
    })
    .where(and(eq(convs.workspaceId, workspaceId), eq(convs.id, conversationId)));

  const canceled = await tx
    .update(deskTurns)
    .set({
      status: "canceled",
      lastErrorCode: reason.slice(0, 120),
      claimToken: null,
      leaseUntil: null,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(
      and(
        eq(deskTurns.workspaceId, workspaceId),
        eq(deskTurns.conversationId, conversationId),
        inArray(deskTurns.status, [...ACTIVE_STATUSES]),
      ),
    )
    .returning({ id: deskTurns.id });
  return canceled.length;
}

export async function reconcileDeskTurnsOnBridgeUpdateInTx(
  tx: Db,
  prev: Pick<
    BridgeRow,
    "id" | "workspaceId" | "sectorId" | "destinationEpoch" | "enabled" | "autoReplyEnabled"
  >,
  next: Pick<
    BridgeRow,
    "id" | "workspaceId" | "sectorId" | "destinationEpoch" | "enabled" | "autoReplyEnabled" | "version"
  >,
  reason: string,
): Promise<{ replanned: number; canceled: number }> {
  const incompatible =
    !next.enabled ||
    next.sectorId === null ||
    next.sectorId !== prev.sectorId ||
    next.destinationEpoch !== prev.destinationEpoch;

  if (incompatible) {
    const canceled = await tx
      .update(deskTurns)
      .set({
        status: "canceled",
        lastErrorCode: reason.slice(0, 120),
        claimToken: null,
        leaseUntil: null,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(deskTurns.workspaceId, next.workspaceId),
          eq(deskTurns.bridgeId, next.id),
          inArray(deskTurns.status, [...ACTIVE_STATUSES]),
        ),
      )
      .returning({ id: deskTurns.id });
    return { replanned: 0, canceled: canceled.length };
  }

  const activeConvIds = tx
    .select({ id: deskTurns.conversationId })
    .from(deskTurns)
    .where(
      and(
        eq(deskTurns.workspaceId, next.workspaceId),
        eq(deskTurns.bridgeId, next.id),
        inArray(deskTurns.status, [...ACTIVE_STATUSES]),
      ),
    );
  await tx
    .update(convs)
    .set({ bindingRevision: next.version })
    .where(
      and(
        eq(convs.workspaceId, next.workspaceId),
        eq(convs.bridgeId, next.id),
        inArray(convs.id, activeConvIds),
      ),
    );

  let canceledCount = 0;
  if (!next.autoReplyEnabled) {
    const offConvs = tx
      .select({ id: convs.id })
      .from(convs)
      .where(
        and(
          eq(convs.workspaceId, next.workspaceId),
          eq(convs.bridgeId, next.id),
          ne(convs.autoReplyOverride, "on"),
        ),
      );
    const canceled = await tx
      .update(deskTurns)
      .set({
        status: "canceled",
        lastErrorCode: "auto_reply_disabled",
        claimToken: null,
        leaseUntil: null,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(deskTurns.workspaceId, next.workspaceId),
          eq(deskTurns.bridgeId, next.id),
          inArray(deskTurns.conversationId, offConvs),
          inArray(deskTurns.status, [...ACTIVE_STATUSES]),
        ),
      )
      .returning({ id: deskTurns.id });
    canceledCount = canceled.length;
  }

  const replanned = await tx
    .update(deskTurns)
    .set({
      bindingRevision: next.version,
      status: "pending",
      lastErrorCode: null,
      availableAt: sql`case when ${deskTurns.status} = 'waiting_config' then clock_timestamp() else least(${deskTurns.availableAt}, ${deskTurns.maxWaitAt}) end`,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(
      and(
        eq(deskTurns.workspaceId, next.workspaceId),
        eq(deskTurns.bridgeId, next.id),
        inArray(deskTurns.status, ["pending", "waiting_provider", "waiting_config"]),
      ),
    )
    .returning({ id: deskTurns.id });
  return { replanned: replanned.length, canceled: canceledCount };
}

export interface DeskWorkerLifecycle {
  cancelBridge(deps: { config: object }, bridgeId: string, reason: string): void;
  cancelConversation(
    deps: { config: object },
    bridgeId: string,
    epoch: number,
    conversationId: string,
    reason: string,
  ): void;
  idle(deps: { config: object }): Promise<void>;
  stop(deps: { config: object }): Promise<void>;
  reset(deps: { config: object }): void;
}

let workerLifecycle: DeskWorkerLifecycle | null = null;

export function registerDeskWorkerLifecycle(lc: DeskWorkerLifecycle): void {
  workerLifecycle = lc;
}

export function getDeskWorkerLifecycle(): DeskWorkerLifecycle | null {
  return workerLifecycle;
}

export type DeskTurnHooksFactory = (deps: AppDeps) => DeskTurnHooks;

let defaultHooksFactory: DeskTurnHooksFactory | null = null;

export function registerDefaultDeskTurnHooks(factory: DeskTurnHooksFactory): void {
  defaultHooksFactory = factory;
}

export function getDefaultDeskTurnHooks(): DeskTurnHooksFactory | null {
  return defaultHooksFactory;
}

export function raceWithTimeout<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(new Error("Desk turn timed out"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      void promise.catch(() => {});
      reject(new Error("Desk turn timed out"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}
