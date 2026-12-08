// Who a Principal Agent tool acts for, and what that person may see. The tools across sectors read and start only with
// the authority of the person who asked, in their own direct message with the agent, and only what that person may
// see: a sector's member sees the sector, whoever configures the workspace sees every one, and spend needs usage
// access. A sector the person may not see answers as one that doesn't exist. Every module under `coordinator/` builds
// its tools on these helpers.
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

/** The Principal Agent as it is now, not as the run started: a role handed over mid-run stops these tools. */
export async function requireCoordinator(ctx: ToolContext) {
  const [row] = await ctx.deps.db
    .select({ isPrimary: agents.isPrimary, archivedAt: agents.archivedAt })
    .from(agents)
    .where(and(eq(agents.workspaceId, ctx.workspaceId), eq(agents.id, ctx.agent.id)));
  if (!row?.isPrimary || row.archivedAt)
    throw new ToolInputError("Only the workspace's Principal Agent coordinates sectors.");
}

/**
 * The person whose request the run answers, still a member of the workspace, asking in their own direct message with
 * the agent. A run nobody asked for (a routine, an assignment's turn, an agent's message) has no one's authority to
 * read sectors with, so it gets none. Asking pins the run to the person: once someone else spoke in it, it refuses,
 * and their messages wait for a run of their own.
 */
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
    // A routine's post and an assignment's turn post as a person who isn't there to ask.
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

/** Every outcome of a coordinator tool, refusals too, is for the person who asked only. */
export function scoped<I>(def: ToolDef<I>): ToolDef<unknown> {
  return define<I>({
    ...def,
    async plan(ctx, input) {
      // Approvals go to the agent's owner, who may not see this DM or its sectors: refuse before the gate
      // whenever a tainted run would otherwise create an approval for someone other than the requester.
      if (ctx.risk.flags.has("A") && ctx.risk.flags.has("B")) {
        const [row] = await ctx.deps.db
          .select({ ownerUserId: agents.ownerUserId })
          .from(agents)
          .where(and(eq(agents.workspaceId, ctx.workspaceId), eq(agents.id, ctx.agent.id)));
        if (!ctx.personId || row?.ownerUserId !== ctx.personId || ctx.agent.ownerUserId !== ctx.personId)
          throw new ToolInputError(
            "This run read outside content and used a secret. Ask again in a new message.",
          );
      }
      return (await def.plan?.(ctx, input)) ?? {};
    },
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

/**
 * The workspace's sectors the person may see: the ones they belong to, or every one when `all` (whoever configures the
 * workspace; for coverage, whoever sees usage).
 */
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

/** A sector the person may see, by its id or its slug. One they may not see reads as missing. */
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

/** A process of the sector (not archived), by its id or its exact name (case doesn't matter). */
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
