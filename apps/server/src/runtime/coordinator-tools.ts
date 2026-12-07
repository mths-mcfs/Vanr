// The Principal Agent's tools across sectors: each sector's state, its processes, starting one, and how much of its
// work decided itself. The agent reads and starts only with the authority of the person who asked, and only what that
// person may see: a sector's member sees the sector, whoever configures the workspace sees every one, and spend and the
// workspace's whole coverage need usage access. A sector the person may not see answers as one that doesn't exist.
// The process launcher, the coverage and the sector budget come in as ports; the server binds the real ones.
import {
  type ActorRef,
  type CoveragePort,
  can,
  type ProcessLaunchPort,
  type ProcessLaunchResult,
  type Role,
  type SectorBudgetPort,
} from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { isStorable } from "@vanr/engine/props";
import { and, count, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { log } from "../logger";
import { define, type ToolContext, type ToolDef, ToolInputError } from "./tools";

const { agents, members, sectors, sectorMembers, processes, processRuns } = schema;

export interface CoordinatorPorts {
  budget: SectorBudgetPort;
  coverage: CoveragePort;
  launch: ProcessLaunchPort;
}

/** The biggest process input the agent may send, as JSON. */
export const PROCESS_INPUT_MAX_CHARS = 16_000;

type SectorRow = typeof sectors.$inferSelect;
type ProcessRow = typeof processes.$inferSelect;

interface Requester {
  userId: string;
  role: Role;
}

const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const usd = (n: number) => `$${n.toFixed(2)}`;
const RUNS_IN_FLIGHT = ["queued", "running", "waiting"] as const;

/** The Principal Agent as it is now, not as the run started: a role handed over mid-run stops these tools. */
async function requireCoordinator(ctx: ToolContext) {
  const [row] = await ctx.deps.db
    .select({ isPrimary: agents.isPrimary, archivedAt: agents.archivedAt })
    .from(agents)
    .where(and(eq(agents.workspaceId, ctx.workspaceId), eq(agents.id, ctx.agent.id)));
  if (!row?.isPrimary || row.archivedAt)
    throw new ToolInputError("Only the workspace's Principal Agent coordinates sectors.");
}

/**
 * The person whose request the run answers, still a member of the workspace. A run nobody asked for (a routine, an
 * agent's message) has no one's authority to read sectors with, so it gets none.
 */
async function requesterOf(ctx: ToolContext): Promise<Requester> {
  const userId = ctx.personId !== undefined ? ctx.personId : (ctx.trigger?.authorId ?? null);
  const refused = new ToolInputError("Sectors are read only for a person who asked in this conversation.");
  if (!userId) throw refused;
  const [member] = await ctx.deps.db
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.workspaceId, ctx.workspaceId), eq(members.userId, userId)));
  if (!member) throw refused;
  return { userId, role: member.role };
}

async function coordinatorRequester(ctx: ToolContext): Promise<Requester> {
  await requireCoordinator(ctx);
  return requesterOf(ctx);
}

const seesEverySector = (r: Requester) => can(r.role, "configure");
const seesSpend = (r: Requester) => can(r.role, "view_usage");

/**
 * The workspace's sectors the person may see: the ones they belong to, or every one when `all` (whoever configures the
 * workspace; for coverage, whoever sees usage).
 */
function visibleSectorsWhere(ctx: ToolContext, r: Requester, all = seesEverySector(r)) {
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
async function findSector(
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
async function findProcess(ctx: ToolContext, sector: SectorRow, ref: string): Promise<ProcessRow> {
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

const sectorRef = z.string().trim().min(1).max(64);

// ---- list_sectors_status ----

const listSectorsStatus = (ports: CoordinatorPorts) =>
  define({
    name: "list_sectors_status",
    description:
      "List the workspace's sectors the person asking may see, each with its state (active or paused), its active processes and its runs in progress. The month's budget shows only to whoever may see spend.",
    effect: "K0",
    input: z.object({}).strict(),
    async run(ctx) {
      const r = await coordinatorRequester(ctx);
      const { db } = ctx.deps;
      const rows = await db
        .select()
        .from(sectors)
        .where(visibleSectorsWhere(ctx, r))
        .orderBy(sectors.name)
        .limit(100);
      if (rows.length === 0) return "No sectors you can see.";
      const ids = rows.map((s) => s.id);
      const active = new Map(
        (
          await db
            .select({ sectorId: processes.sectorId, n: count() })
            .from(processes)
            .where(
              and(
                eq(processes.workspaceId, ctx.workspaceId),
                inArray(processes.sectorId, ids),
                eq(processes.status, "active"),
              ),
            )
            .groupBy(processes.sectorId)
        ).map((p) => [p.sectorId, p.n]),
      );
      const inFlight = new Map(
        (
          await db
            .select({ sectorId: processRuns.sectorId, n: count() })
            .from(processRuns)
            .where(
              and(
                eq(processRuns.workspaceId, ctx.workspaceId),
                inArray(processRuns.sectorId, ids),
                inArray(processRuns.status, [...RUNS_IN_FLIGHT]),
              ),
            )
            .groupBy(processRuns.sectorId)
        ).map((p) => [p.sectorId, p.n]),
      );
      const at = ctx.deps.now();
      const lines: string[] = [];
      for (const s of rows) {
        const state =
          s.status === "paused"
            ? `paused${s.pausedReason ? `: ${short(s.pausedReason, 200)}` : ""}`
            : "active";
        const parts = [
          `${s.id} · "${s.name}" (${s.slug})`,
          state,
          `${active.get(s.id) ?? 0} active processes`,
          `${inFlight.get(s.id) ?? 0} runs in progress`,
        ];
        if (seesSpend(r)) {
          const b = await ports.budget.status({ workspaceId: ctx.workspaceId, sectorId: s.id, at });
          parts.push(
            b.limitUsd === null
              ? `${usd(b.spentUsd)} spent in ${b.period}, no cap`
              : `${usd(b.spentUsd)} of ${usd(b.limitUsd)} spent in ${b.period}`,
          );
        }
        lines.push(parts.join(" · "));
      }
      return lines.join("\n");
    },
  });

// ---- list_sector_processes ----

const listSectorProcesses = () =>
  define({
    name: "list_sector_processes",
    description:
      "List a sector's processes (by the sector's id or slug), with each one's state and published version. Only an active, published process can be started with trigger_sector_process.",
    effect: "K0",
    input: z.object({ sector: sectorRef }).strict(),
    async run(ctx, input) {
      const r = await coordinatorRequester(ctx);
      const sector = await findSector(ctx, r, input.sector);
      const rows = await ctx.deps.db
        .select()
        .from(processes)
        .where(
          and(
            eq(processes.workspaceId, ctx.workspaceId),
            eq(processes.sectorId, sector.id),
            ne(processes.status, "archived"),
          ),
        )
        .orderBy(processes.name)
        .limit(200);
      if (rows.length === 0) return `${sector.name} has no processes.`;
      const head = sector.status === "paused" ? `${sector.name} is paused: nothing in it starts now.\n` : "";
      return (
        head +
        rows
          .map((p) => {
            const version = p.version === null ? "never published" : `v${p.version}`;
            const startable = p.status === "active" && p.version !== null && sector.status === "active";
            const about = p.description ? ` — ${short(p.description, 160)}` : "";
            return `${p.id} · "${p.name}" · ${p.status} · ${version}${startable ? " · can start" : ""}${about}`;
          })
          .join("\n")
      );
    },
  });

// ---- trigger_sector_process ----

const processInput = z
  .record(z.string().min(1).max(64), z.unknown())
  .refine((v) => Object.keys(v).length <= 50, "At most 50 fields")
  .refine((v) => JSON.stringify(v).length <= PROCESS_INPUT_MAX_CHARS, {
    message: `At most ${PROCESS_INPUT_MAX_CHARS} characters of JSON`,
  });

const triggerInput = z
  .object({
    sector: sectorRef,
    process: z.string().trim().min(1).max(200),
    input: processInput.optional(),
    /** The same key starts the process once: a retry gets the first run. */
    idempotencyKey: z
      .string()
      .regex(/^[A-Za-z0-9._:-]{1,128}$/, "1-128 letters, digits, '.', '_', ':' or '-'")
      .optional(),
    dryRun: z.boolean().optional(),
  })
  .strict()
  .refine(isStorable, { message: "Text with a NUL or a broken character" });

type TriggerInput = z.infer<typeof triggerInput>;

/**
 * Everything a start needs, checked again right before it runs: the state may change after an approval. Whoever sees
 * the sector may start its processes through the Principal Agent: its members (lead or member) and whoever
 * configures the workspace.
 */
async function resolveStart(ctx: ToolContext, input: TriggerInput) {
  const r = await coordinatorRequester(ctx);
  const sector = await findSector(ctx, r, input.sector);
  if (sector.status !== "active")
    throw new ToolInputError(`${sector.name} is paused: its processes don't start until it resumes.`);
  const process = await findProcess(ctx, sector, input.process);
  if (process.status !== "active" || process.version === null)
    throw new ToolInputError(
      `"${process.name}" can't start: it is ${process.version === null ? "not published" : process.status}.`,
    );
  // Scoped to the person, so one person's key never hands them another's run.
  const dedupeKey = input.idempotencyKey ? `coordinator:${r.userId}:${input.idempotencyKey}` : null;
  return { requester: r, sector, process, dedupeKey };
}

function launchOutcome(result: ProcessLaunchResult, name: string, sectorName: string) {
  if (result.ok) {
    const { run } = result;
    return {
      content: result.duplicate
        ? `This key already started run ${run.id} of "${name}" (v${run.version}, ${run.status}); nothing new started.`
        : `Started run ${run.id} of "${name}" in ${sectorName} (v${run.version}, ${run.status}).`,
    };
  }
  const why: Record<typeof result.reason, string> = {
    budget: `${sectorName} has spent its budget for the month: "${name}" didn't start.`,
    not_found: `Process ${name} not found in ${sectorName}. Use list_sector_processes.`,
    not_published: `"${name}" can't start: it is not published.`,
    process_paused: `"${name}" is paused: it doesn't start until it resumes.`,
    sector_paused: `${sectorName} is paused: its processes don't start until it resumes.`,
  };
  return { content: why[result.reason], isError: true };
}

const triggerSectorProcess = (ports: CoordinatorPorts) =>
  define<TriggerInput>({
    name: "trigger_sector_process",
    description:
      "Start one of a sector's processes (sector by id or slug, process by id or exact name) with an input object. Pass an idempotencyKey so a retry doesn't start it twice; dryRun shows what it would do without doing it.",
    effect: "K1",
    input: triggerInput,
    async plan(ctx, input) {
      const { sector, process, dedupeKey } = await resolveStart(ctx, input);
      const mode = input.dryRun ? "dry_run" : "live";
      return {
        payload: { sectorId: sector.id, processId: process.id, input: input.input ?? {}, mode, dedupeKey },
        preview: {
          title: `Start "${process.name}" in ${sector.name}${input.dryRun ? " (dry run)" : ""}`,
          body: JSON.stringify(input.input ?? {}, null, 2),
        },
      };
    },
    async run(ctx, input) {
      const { sector, process, dedupeKey } = await resolveStart(ctx, input);
      const startedBy: ActorRef = { type: "agent", id: ctx.agent.id };
      let result: ProcessLaunchResult;
      try {
        result = await ports.launch.launch({
          workspaceId: ctx.workspaceId,
          processId: process.id,
          input: input.input ?? {},
          mode: input.dryRun ? "dry_run" : "live",
          dedupeKey,
          startedBy,
          trigger: "coordinator",
        });
      } catch (err) {
        log.error("coordinator.launch_failed", { processId: process.id, err });
        const failed = new ToolInputError(`"${process.name}" could not start now. Try again later.`);
        // The launch may have started the run before it failed: a retry with the same key finds it.
        failed.reached = true;
        throw failed;
      }
      // A run in another sector would mean the port answered for the wrong process: never show it.
      if (result.ok && (result.run.processId !== process.id || result.run.sectorId !== sector.id)) {
        log.error("coordinator.launch_mismatch", { processId: process.id, runId: result.run.id });
        throw new ToolInputError(`"${process.name}" could not start now. Try again later.`);
      }
      return launchOutcome(result, process.name, sector.name);
    },
  });

// ---- inspect_knowledge_coverage ----

const inspectKnowledgeCoverage = (ports: CoordinatorPorts) =>
  define({
    name: "inspect_knowledge_coverage",
    description:
      "How much of a sector's work decided itself in the last 7 or 30 days: automatic, blocked by a rule, or stopped by a knowledge gap. Without a sector, the whole workspace (only for whoever may see usage).",
    effect: "K0",
    input: z.object({ sector: sectorRef.optional(), window: z.enum(["7d", "30d"]).default("7d") }).strict(),
    async run(ctx, input) {
      const r = await coordinatorRequester(ctx);
      let sector: SectorRow | null = null;
      if (input.sector) sector = await findSector(ctx, r, input.sector, seesSpend(r));
      else if (!seesSpend(r))
        throw new ToolInputError("The whole workspace's coverage needs usage access; name a sector.");
      const c = await ports.coverage.coverage({
        workspaceId: ctx.workspaceId,
        sectorId: sector?.id ?? null,
        window: input.window,
        at: ctx.deps.now(),
      });
      const pct = (n: number) => (c.total > 0 ? `${Math.round((n / c.total) * 100)}%` : "0%");
      const where = sector ? sector.name : "The workspace";
      return `${where}, last ${input.window}: ${c.total} decisions · ${c.automatic} automatic (${pct(c.automatic)}) · ${c.blocked} blocked (${pct(c.blocked)}) · ${c.gaps} knowledge gaps (${pct(c.gaps)})`;
    },
  });

/** The Principal Agent's tools across sectors, over the ports the server binds. */
export function coordinatorTools(ports: CoordinatorPorts): ToolDef<unknown>[] {
  return [
    listSectorsStatus(ports),
    listSectorProcesses(),
    triggerSectorProcess(ports),
    inspectKnowledgeCoverage(ports),
  ];
}
