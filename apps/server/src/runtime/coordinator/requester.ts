// Enforces requester-only authority in their own DM; hidden sectors answer as missing.
import { can, type MessageMeta, type Role } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { and, count, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { define, type ToolContext, type ToolDef, ToolInputError, type ToolResult } from "../tools";

const { agents, channelMemberships, members, messages, sectors, sectorMembers, processes } = schema;

export type SectorRow = typeof sectors.$inferSelect;
export type ProcessRow = typeof processes.$inferSelect;

export interface Requester {
  userId: string;
  role: Role;
}

export const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
export const usd = (n: number) => `$${n.toFixed(2)}`;

export async function requireCoordinator(ctx: ToolContext) {
  const [row] = await ctx.deps.db
    .select({ isPrimary: agents.isPrimary, archivedAt: agents.archivedAt })
    .from(agents)
    .where(and(eq(agents.workspaceId, ctx.workspaceId), eq(agents.id, ctx.agent.id)));
  if (!row?.isPrimary || row.archivedAt)
    throw new ToolInputError("Only the workspace's Principal Agent coordinates sectors.");
}

/** Requires live member in their own DM; triggerless runs get none; pins run to user. */
export async function coordinatorRequester(ctx: ToolContext): Promise<Requester> {
  await requireCoordinator(ctx);
  const { db } = ctx.deps;
  if (ctx.channel.kind !== "dm")
    throw new ToolInputError("Ask the Principal Agent in a direct message to inspect or coordinate sectors.");
  const userId = ctx.personId ?? null;
  const nobody = new ToolInputError("Sectors are read only for a person who asked in this conversation.");
  if (!userId || ctx.routineMode) throw nobody;
  if (ctx.personStore?.() !== userId) throw new ToolInputError("Someone else spoke in this run; ask again.");
  const [others] = await db
    .select({ n: count() })
    .from(channelMemberships)
    .where(
      and(
        eq(channelMemberships.channelId, ctx.channel.id),
        eq(channelMemberships.memberType, "person"),
        ne(channelMemberships.memberId, userId),
      ),
    );
  if ((others?.n ?? 0) > 0)
    throw new ToolInputError("Ask the Principal Agent in a direct message to inspect or coordinate sectors.");
  if (ctx.trigger) {
    const [m] = await db
      .select({ meta: messages.meta })
      .from(messages)
      .where(eq(messages.id, ctx.trigger.id));
    const meta = m?.meta as MessageMeta | undefined;
    if (meta?.routine || meta?.assignmentTurn) throw nobody;
  }
  const [member] = await db
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.workspaceId, ctx.workspaceId), eq(members.userId, userId)));
  if (!member) throw nobody;
  return { userId, role: member.role };
}

/** Scopes tool output and approvals strictly to the requester (control.ts `canDecideFor`). */
export function scoped<I>(def: ToolDef<I>): ToolDef<unknown> {
  return define<I>({
    ...def,
    async run(ctx, input, planned): Promise<ToolResult> {
      try {
        const out = await def.run(ctx, input, planned);
        return typeof out === "string"
          ? { content: out, requesterScoped: true }
          : { ...out, requesterScoped: true };
      } catch (err) {
        if (!(err instanceof ToolInputError)) throw err;
        return { content: err.message, isError: true, requesterScoped: true, reached: err.reached };
      }
    },
  });
}

export const seesEverySector = (r: Requester) => can(r.role, "configure");
export const seesSpend = (r: Requester) => can(r.role, "view_usage");

export function visibleSectorsWhere(ctx: ToolContext, r: Requester, all = seesEverySector(r)) {
  return and(
    eq(sectors.workspaceId, ctx.workspaceId),
    isNull(sectors.archivedAt),
    all
      ? undefined
      : inArray(
          sectors.id,
          ctx.deps.db
            .select({ id: sectorMembers.sectorId })
            .from(sectorMembers)
            .where(and(eq(sectorMembers.workspaceId, ctx.workspaceId), eq(sectorMembers.userId, r.userId))),
        ),
  );
}

export async function findSector(
  ctx: ToolContext,
  r: Requester,
  ref: string,
  all = seesEverySector(r),
): Promise<SectorRow> {
  const [row] = await ctx.deps.db
    .select()
    .from(sectors)
    .where(
      and(visibleSectorsWhere(ctx, r, all), or(eq(sectors.id, ref), eq(sectors.slug, ref.toLowerCase()))),
    )
    .limit(1);
  if (!row) throw new ToolInputError(`Sector ${ref} not found. Use list_sectors_status.`);
  return row;
}

export async function findProcess(ctx: ToolContext, sector: SectorRow, ref: string): Promise<ProcessRow> {
  const rows = await ctx.deps.db
    .select()
    .from(processes)
    .where(
      and(
        eq(processes.workspaceId, ctx.workspaceId),
        eq(processes.sectorId, sector.id),
        ne(processes.status, "archived"),
        or(eq(processes.id, ref), sql`lower(${processes.name}) = ${ref.toLowerCase()}`),
      ),
    )
    .limit(2);
  const byId = rows.find((p) => p.id === ref);
  if (byId) return byId;
  if (rows.length > 1) throw new ToolInputError(`More than one process is called "${ref}"; use its id`);
  const [row] = rows;
  if (!row)
    throw new ToolInputError(`Process ${ref} not found in ${sector.name}. Use list_sector_processes.`);
  return row;
}

export const sectorRef = z.string().trim().min(1).max(64);
