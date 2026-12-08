// The Principal Agent's tools across sectors: each sector's state, its processes, starting one, and how much of its
// work decided itself. The agent reads and starts only with the authority of the person who asked, and only what that
// person may see: a sector's member sees the sector, whoever configures the workspace sees every one, and spend and the
// workspace's whole coverage need usage access. A sector the person may not see answers as one that doesn't exist.
// They answer only in the person's own direct message with the agent, to that person alone: every result, refusals
// included, is requester-scoped, so compacted history never hands it to someone else.
// Starting a process takes the same authority as the HTTP route: a lead of the sector or whoever configures the
// workspace (a plain member reads and simulates only), read again in the launch's transaction (`authorize`).
// The process launcher, the coverage and the sector budget come in as ports; the server binds the real ones.
import {
  type ActorRef,
  type CoveragePort,
  can,
  type MessageMeta,
  type ProcessLaunchInput,
  type ProcessLaunchResult,
  type ProcessRunMode,
  type Role,
  type SectorBudgetPort,
} from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { isStorable } from "@vanr/engine/props";
import { and, count, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { HttpError } from "../http";
import { log } from "../logger";
import { define, type ToolContext, type ToolDef, ToolInputError, type ToolResult } from "./tools";

const { agents, channelMemberships, members, messages, sectors, sectorMembers, processes, processRuns } =
  schema;

export interface CoordinatorPorts {
  budget: SectorBudgetPort;
  /** The coverage as the person the agent acts for sees it (only the conversations they read count). */
  coverage(viewer: { workspaceId: string; userId: string }): CoveragePort;
  /** `authorize`: the person whose authority starts the run, read again inside the launch's transaction. */
  launch: {
    launch(input: ProcessLaunchInput & { authorize?: { userId: string } }): Promise<ProcessLaunchResult>;
  };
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
 * The person whose request the run answers, still a member of the workspace, asking in their own direct message with
 * the agent. A run nobody asked for (a routine, an assignment's turn, an agent's message) has no one's authority to
 * read sectors with, so it gets none. Asking pins the run to the person: once someone else spoke in it, it refuses,
 * and their messages wait for a run of their own.
 */
async function coordinatorRequester(ctx: ToolContext): Promise<Requester> {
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
function scoped<I>(def: ToolDef<I>): ToolDef<unknown> {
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
  scoped({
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
  scoped({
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

/** The exact start a plan pins (what an approval covers), or why it can't start. */
type PlannedStart =
  | {
      sectorId: string;
      processId: string;
      version: number;
      input: Record<string, unknown>;
      mode: ProcessRunMode;
      dedupeKey: string | null;
    }
  | { refused: string };

/** Whether the person may start the sector's processes: a lead of it, or whoever configures the workspace. */
async function startsIn(ctx: ToolContext, r: Requester, sector: SectorRow): Promise<boolean> {
  if (can(r.role, "configure")) return true;
  const [m] = await ctx.deps.db
    .select({ role: sectorMembers.role })
    .from(sectorMembers)
    .where(
      and(
        eq(sectorMembers.workspaceId, ctx.workspaceId),
        eq(sectorMembers.sectorId, sector.id),
        eq(sectorMembers.userId, r.userId),
      ),
    );
  return m?.role === "lead";
}

const notStarter = (sector: SectorRow) =>
  `Only ${sector.name}'s leads and workspace admins start its processes; ask one of them.`;

const startable = (sector: SectorRow, process: ProcessRow): string | null => {
  if (sector.status !== "active")
    return `${sector.name} is paused: its processes don't start until it resumes.`;
  if (process.status !== "active" || process.version === null)
    return `"${process.name}" can't start: it is ${process.version === null ? "not published" : process.status}.`;
  return null;
};

/**
 * The start the call asks for, by names. Whoever may start it over HTTP may start it through the Principal Agent: the
 * sector's leads and whoever configures the workspace. A plain member sees the sector and is refused.
 */
async function planStart(
  ctx: ToolContext,
  input: TriggerInput,
): Promise<{
  payload: PlannedStart;
  sector?: SectorRow;
  process?: ProcessRow;
}> {
  try {
    const r = await coordinatorRequester(ctx);
    const sector = await findSector(ctx, r, input.sector);
    const process = await findProcess(ctx, sector, input.process);
    const why = startable(sector, process);
    if (why || process.version === null) return { payload: { refused: why ?? "" } };
    if (!(await startsIn(ctx, r, sector))) return { payload: { refused: notStarter(sector) } };
    const mode = input.dryRun ? "dry_run" : "live";
    // Scoped to the person and the mode: one person's key never hands them another's run, and a dry run never stands
    // in for the live one.
    const dedupeKey = input.idempotencyKey ? `coordinator:${r.userId}:${mode}:${input.idempotencyKey}` : null;
    const payload = { sectorId: sector.id, processId: process.id, version: process.version };
    return { payload: { ...payload, input: input.input ?? {}, mode, dedupeKey }, sector, process };
  } catch (err) {
    if (err instanceof ToolInputError) return { payload: { refused: err.message } };
    throw err;
  }
}

/**
 * The planned start checked again by its ids right before it runs: the state may change after an approval, and a
 * rename or a new version must not swap in another process than the one planned.
 */
async function recheckStart(ctx: ToolContext, planned: Exclude<PlannedStart, { refused: string }>) {
  const r = await coordinatorRequester(ctx);
  const gone = new ToolInputError("The process planned is no longer there to start; ask again.");
  const [sector] = await ctx.deps.db
    .select()
    .from(sectors)
    .where(and(visibleSectorsWhere(ctx, r), eq(sectors.id, planned.sectorId)));
  if (!sector) throw gone;
  const [process] = await ctx.deps.db
    .select()
    .from(processes)
    .where(
      and(
        eq(processes.workspaceId, ctx.workspaceId),
        eq(processes.sectorId, sector.id),
        eq(processes.id, planned.processId),
        ne(processes.status, "archived"),
      ),
    );
  if (!process) throw gone;
  const why = startable(sector, process);
  if (why) throw new ToolInputError(why);
  if (!(await startsIn(ctx, r, sector))) throw new ToolInputError(notStarter(sector));
  if (process.version !== planned.version)
    throw new ToolInputError(
      `"${process.name}" changed (now v${process.version}) since it was planned; ask again.`,
    );
  return { sector, process, requester: r };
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
  scoped<TriggerInput>({
    name: "trigger_sector_process",
    description:
      "Start one of a sector's processes (sector by id or slug, process by id or exact name) with an input object. Pass an idempotencyKey so a retry doesn't start it twice; dryRun shows what it would do without doing it.",
    // A started process can't be undone and may act outside: a tainted run asks a person first (as `start_job`).
    effect: "K2",
    input: triggerInput,
    async plan(ctx, input) {
      const { payload, sector, process } = await planStart(ctx, input);
      // A refused call does nothing: it reads as such, and its refusal comes back from `run`, scoped.
      if ("refused" in payload || !sector || !process)
        return { effect: "K0", destination: { kind: "none" }, payload };
      return {
        payload,
        preview: {
          title: `Start "${process.name}" in ${sector.name}${input.dryRun ? " (dry run)" : ""}`,
          body: JSON.stringify(payload.input, null, 2),
        },
      };
    },
    async run(ctx, input, planned) {
      const payload = (planned?.payload as PlannedStart | undefined) ?? (await planStart(ctx, input)).payload;
      if ("refused" in payload) throw new ToolInputError(payload.refused);
      const { sector, process, requester } = await recheckStart(ctx, payload);
      const startedBy: ActorRef = { type: "agent", id: ctx.agent.id };
      let result: ProcessLaunchResult;
      try {
        result = await ports.launch.launch({
          workspaceId: ctx.workspaceId,
          processId: process.id,
          input: payload.input,
          mode: payload.mode,
          dedupeKey: payload.dedupeKey,
          startedBy,
          trigger: "coordinator",
          authorize: { userId: requester.userId },
        });
      } catch (err) {
        // The person's role, read again in the launch's transaction, no longer lets them start it: nothing started.
        if (err instanceof HttpError && (err.status === 403 || err.status === 404))
          throw new ToolInputError(notStarter(sector));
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
  scoped({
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
      const c = await ports.coverage({ workspaceId: ctx.workspaceId, userId: r.userId }).coverage({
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
