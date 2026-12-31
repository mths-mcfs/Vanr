// Status and launch tools; launch rechecks authority inside its tx.
import { type ActorRef, can, type ProcessLaunchResult, type ProcessRunMode } from "@vanr/contract";
import { isStorable } from "@vanr/core/props";
import { schema } from "@vanr/engine/db";
import { and, count, eq, inArray, ne } from "drizzle-orm";
import { z } from "zod";
import { HttpError } from "../../http";
import { log } from "../../logger";
import { TOOL_OUTPUT_MAX, type ToolContext, ToolInputError } from "../tools";
import type { CoordinatorPorts } from "./index";
import {
  coordinatorRequester,
  findProcess,
  findSector,
  type ProcessRow,
  type Requester,
  type SectorRow,
  scoped,
  sectorRef,
  seesSpend,
  short,
  usd,
  visibleSectorsWhere,
} from "./requester";

const { sectors, sectorMembers, processes, processRuns } = schema;

export const PROCESS_INPUT_MAX_CHARS = 16_000;

const RUNS_IN_FLIGHT = ["queued", "running", "waiting"] as const;

function pageFooter(label: string, offset: number, shown: number, total: number): string {
  if (offset === 0 && total <= shown) return "";
  const end = offset + shown;
  const more = total > end ? ` (${total - end} more; pass offset: ${end} to continue)` : "";
  return `\nShowing ${offset + 1}-${end} of ${total} ${label}${more}.`;
}

function fitPagedLines(
  head: string,
  lines: readonly string[],
  label: string,
  offset: number,
  total: number,
): string {
  const kept: string[] = [];
  let bodyLen = 0;
  for (const line of lines) {
    const nextBodyLen = kept.length === 0 ? line.length : bodyLen + 1 + line.length;
    const nextFooter = pageFooter(label, offset, kept.length + 1, total);
    if (head.length + nextBodyLen + nextFooter.length > TOOL_OUTPUT_MAX) break;
    kept.push(line);
    bodyLen = nextBodyLen;
  }
  if (kept.length === 0 && lines[0] !== undefined) {
    const footer = pageFooter(label, offset, 1, total);
    const room = Math.max(0, TOOL_OUTPUT_MAX - head.length - footer.length);
    const first = room > 0 ? short(lines[0], room) : "";
    return head + first + footer;
  }
  return head + kept.join("\n") + pageFooter(label, offset, kept.length, total);
}

export const listSectorsStatus = (ports: CoordinatorPorts) =>
  scoped({
    name: "list_sectors_status",
    description:
      "List the workspace's sectors the person asking may see, each with its state (active or paused), its active processes and its runs in progress. The month's budget shows only to whoever may see spend. Supports limit and offset pagination.",
    effect: "K0",
    input: z
      .object({
        limit: z.number().int().min(1).max(200).default(100),
        offset: z.number().int().min(0).default(0),
      })
      .strict(),
    async run(ctx, input) {
      const r = await coordinatorRequester(ctx);
      const { db } = ctx.deps;
      const where = visibleSectorsWhere(ctx, r);
      const [counted] = await db.select({ n: count() }).from(sectors).where(where);
      const total = counted?.n ?? 0;
      if (total === 0) return "No sectors you can see.";
      const rows = await db
        .select()
        .from(sectors)
        .where(where)
        .orderBy(sectors.name, sectors.id)
        .offset(input.offset)
        .limit(input.limit);
      if (rows.length === 0) return `No more sectors at offset ${input.offset} (${total} total).`;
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
      return fitPagedLines("", lines, "sectors", input.offset, total);
    },
  });

export const listSectorProcesses = () =>
  scoped({
    name: "list_sector_processes",
    description:
      "List a sector's processes (by the sector's id or slug), with each one's state and published version. Only an active, published process can be started with trigger_sector_process. Supports limit and offset pagination.",
    effect: "K0",
    input: z
      .object({
        sector: sectorRef,
        limit: z.number().int().min(1).max(500).default(200),
        offset: z.number().int().min(0).default(0),
      })
      .strict(),
    async run(ctx, input) {
      const r = await coordinatorRequester(ctx);
      const sector = await findSector(ctx, r, input.sector);
      const where = and(
        eq(processes.workspaceId, ctx.workspaceId),
        eq(processes.sectorId, sector.id),
        ne(processes.status, "archived"),
      );
      const [counted] = await ctx.deps.db.select({ n: count() }).from(processes).where(where);
      const total = counted?.n ?? 0;
      if (total === 0) return `${sector.name} has no processes.`;
      const rows = await ctx.deps.db
        .select()
        .from(processes)
        .where(where)
        .orderBy(processes.name, processes.id)
        .offset(input.offset)
        .limit(input.limit);
      if (rows.length === 0)
        return `No more processes in ${sector.name} at offset ${input.offset} (${total} total).`;
      const head = sector.status === "paused" ? `${sector.name} is paused: nothing in it starts now.\n` : "";
      const lines = rows.map((p) => {
        const version = p.version === null ? "never published" : `v${p.version}`;
        const startable = p.status === "active" && p.version !== null && sector.status === "active";
        const about = p.description ? ` — ${short(p.description, 160)}` : "";
        return `${p.id} · "${p.name}" · ${p.status} · ${version}${startable ? " · can start" : ""}${about}`;
      });
      return fitPagedLines(head, lines, "processes", input.offset, total);
    },
  });

export const processInput = z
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
    idempotencyKey: z
      .string()
      .regex(/^[A-Za-z0-9._:-]{1,128}$/, "1-128 letters, digits, '.', '_', ':' or '-'")
      .optional(),
    dryRun: z.boolean().optional(),
  })
  .strict()
  .refine(isStorable, { message: "Text with a NUL or a broken character" });

type TriggerInput = z.infer<typeof triggerInput>;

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

export async function startsIn(ctx: ToolContext, r: Requester, sector: SectorRow): Promise<boolean> {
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

export const startable = (sector: SectorRow, process: ProcessRow): string | null => {
  if (sector.status !== "active")
    return `${sector.name} is paused: its processes don't start until it resumes.`;
  if (process.status !== "active" || process.version === null)
    return `"${process.name}" can't start: it is ${process.version === null ? "not published" : process.status}.`;
  return null;
};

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
    // Scope dedupeKey by userId and mode to isolate users and dry/live runs.
    const dedupeKey = input.idempotencyKey ? `coordinator:${r.userId}:${mode}:${input.idempotencyKey}` : null;
    const payload = { sectorId: sector.id, processId: process.id, version: process.version };
    return { payload: { ...payload, input: input.input ?? {}, mode, dedupeKey }, sector, process };
  } catch (err) {
    if (err instanceof ToolInputError) return { payload: { refused: err.message } };
    throw err;
  }
}

/** Rechecks planned IDs before launch so renames/new versions cannot swap processes. */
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

export const triggerSectorProcess = (ports: CoordinatorPorts) =>
  scoped<TriggerInput>({
    name: "trigger_sector_process",
    description:
      "Start one of a sector's processes (sector by id or slug, process by id or exact name) with an input object. Pass an idempotencyKey so a retry doesn't start it twice; dryRun shows what it would do without doing it.",
    effect: "K2",
    input: triggerInput,
    async plan(ctx, input) {
      const { payload, sector, process } = await planStart(ctx, input);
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
      // Run acts as requester; `trigger: "coordinator"` marks Principal Agent origin.
      const startedBy: ActorRef = { type: "person", id: requester.userId };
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
        if (err instanceof HttpError && (err.status === 403 || err.status === 404))
          throw new ToolInputError(notStarter(sector));
        log.error("coordinator.launch_failed", { processId: process.id, err });
        const failed = new ToolInputError(`"${process.name}" could not start now. Try again later.`);
        failed.reached = true;
        throw failed;
      }
      // Fail closed if port returns a run for the wrong process or sector.
      if (result.ok && (result.run.processId !== process.id || result.run.sectorId !== sector.id)) {
        log.error("coordinator.launch_mismatch", { processId: process.id, runId: result.run.id });
        throw new ToolInputError(`"${process.name}" could not start now. Try again later.`);
      }
      return launchOutcome(result, process.name, sector.name);
    },
  });

export const inspectKnowledgeCoverage = (ports: CoordinatorPorts) =>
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
