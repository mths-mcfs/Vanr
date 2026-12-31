import type { ProcessLaunchResult, ProcessRunMode, ProcessRunStatus } from "@vanr/contract";
import { isStorable, storableText } from "@vanr/core/props";
import { schema } from "@vanr/engine/db";
import { and, eq, ne } from "drizzle-orm";
import { z } from "zod";
import { HttpError } from "../../http";
import { log } from "../../logger";
import { type ToolContext, ToolInputError } from "../tools";
import type { CoordinatorPorts } from "./index";
import {
  coordinatorRequester,
  findProcess,
  findSector,
  type Requester,
  scoped,
  sectorRef,
  short,
  visibleSectorsWhere,
} from "./requester";
import { processInput, startable, startsIn } from "./status";

const { sectors, processes } = schema;

const batchInput = z
  .object({
    batchKey: z.string().regex(/^[A-Za-z0-9._:-]{1,96}$/, "1-96 letters, digits, '.', '_', ':' or '-'"),
    items: z
      .array(
        z
          .object({
            sector: sectorRef,
            process: z.string().trim().min(1).max(200),
            input: processInput.optional(),
            mode: z.enum(["live", "dry_run"]).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(20),
  })
  .strict()
  .refine(isStorable, { message: "Text with a NUL or a broken character" });

type BatchInput = z.infer<typeof batchInput>;
type ItemRef = { index: number; sector: string; process: string; mode: ProcessRunMode };
type PlannedRunnable = ItemRef & {
  kind: "run";
  sectorId: string;
  sectorName: string;
  processId: string;
  processName: string;
  version: number;
  input: Record<string, unknown>;
  dedupeKey: string;
};
type PlannedBatchItem =
  | PlannedRunnable
  | (ItemRef & { kind: "failed"; code: string; error: string; sectorId?: string });
type PlannedBatch = { refused: string } | { batchKey: string; items: PlannedBatchItem[] };
type BatchResultItem =
  | (ItemRef & { status: "failed"; code: string; error: string })
  | {
      index: number;
      sectorId: string;
      sectorName: string;
      processId: string;
      processName: string;
      mode: ProcessRunMode;
      status: "launched" | "reused";
      runId: string;
      runStatus: ProcessRunStatus;
      version: number;
    };

const REFUSAL_TEXT: Record<Extract<ProcessLaunchResult, { ok: false }>["reason"], string> = {
  budget: "Sector budget exhausted.",
  not_found: "Not found",
  not_published: "Process is not published.",
  process_paused: "Process is paused.",
  sector_paused: "Sector is paused.",
};

const failedResult = (item: ItemRef, code: string, error: string): BatchResultItem => ({
  index: item.index,
  sector: item.sector,
  process: item.process,
  mode: item.mode,
  status: "failed",
  code,
  error,
});

async function orNull<T>(work: () => Promise<T>): Promise<T | null> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof ToolInputError) return null;
    throw err;
  }
}

async function planBatch(ctx: ToolContext, input: BatchInput): Promise<PlannedBatch> {
  let r: Requester;
  try {
    r = await coordinatorRequester(ctx);
  } catch (err) {
    if (err instanceof ToolInputError) return { refused: err.message };
    throw err;
  }
  const items: PlannedBatchItem[] = [];
  for (const [index, item] of input.items.entries()) {
    const mode: ProcessRunMode = item.mode ?? "live";
    const ref: ItemRef = { index, sector: item.sector, process: item.process, mode };
    const sector = await orNull(() => findSector(ctx, r, item.sector));
    if (!sector || !(await startsIn(ctx, r, sector))) {
      items.push({ ...ref, kind: "failed", code: "not_found", error: "Not found" });
      continue;
    }
    const process = await orNull(() => findProcess(ctx, sector, item.process));
    if (!process) {
      items.push({ ...ref, kind: "failed", code: "not_found", error: "Not found" });
      continue;
    }
    const why = startable(sector, process);
    if (why || process.version === null) {
      items.push({
        ...ref,
        kind: "failed",
        code: "not_startable",
        error: why ?? "Not startable",
        sectorId: sector.id,
      });
      continue;
    }
    items.push({
      ...ref,
      kind: "run",
      sectorId: sector.id,
      sectorName: sector.name,
      processId: process.id,
      processName: process.name,
      version: process.version,
      input: item.input ?? {},
      dedupeKey: `coordinator-batch:${r.userId}:${mode}:${input.batchKey}:${index}`,
    });
  }
  return { batchKey: input.batchKey, items };
}

async function starterSector(ctx: ToolContext, r: Requester, sectorId: string) {
  const [sector] = await ctx.deps.db
    .select()
    .from(sectors)
    .where(and(visibleSectorsWhere(ctx, r), eq(sectors.id, sectorId)));
  return sector && (await startsIn(ctx, r, sector)) ? sector : null;
}

async function runPlannedItem(
  ctx: ToolContext,
  ports: CoordinatorPorts,
  r: Requester,
  batchKey: string,
  item: PlannedRunnable,
): Promise<BatchResultItem> {
  const sector = await starterSector(ctx, r, item.sectorId);
  if (!sector) return failedResult(item, "not_found", "Not found");
  const [process] = await ctx.deps.db
    .select()
    .from(processes)
    .where(
      and(
        eq(processes.workspaceId, ctx.workspaceId),
        eq(processes.sectorId, sector.id),
        eq(processes.id, item.processId),
        ne(processes.status, "archived"),
      ),
    );
  if (!process) return failedResult(item, "not_found", "Not found");
  const why = startable(sector, process);
  if (why) return failedResult(item, "not_startable", why);
  if (process.version !== item.version)
    return failedResult(
      item,
      "version_changed",
      `"${process.name}" changed (now v${process.version}) since it was planned; ask again.`,
    );
  let result: ProcessLaunchResult;
  try {
    result = await ports.launch.launch({
      workspaceId: ctx.workspaceId,
      processId: process.id,
      input: item.input,
      mode: item.mode,
      dedupeKey: item.dedupeKey,
      startedBy: { type: "person", id: r.userId },
      trigger: "coordinator",
      authorize: { userId: r.userId },
    });
  } catch (err) {
    if (err instanceof HttpError && (err.status === 403 || err.status === 404))
      return failedResult(item, "not_found", "Not found");
    log.error("coordinator.batch_launch_failed", { batchKey, processId: process.id, err });
    return failedResult(item, "launch_failed", "Could not start now. Try again later.");
  }
  if (!result.ok) return failedResult(item, result.reason, REFUSAL_TEXT[result.reason]);
  if (
    result.run.processId !== process.id ||
    result.run.sectorId !== sector.id ||
    (!result.duplicate && result.run.version !== item.version)
  ) {
    log.error("coordinator.batch_launch_mismatch", { batchKey, processId: process.id, runId: result.run.id });
    return failedResult(item, "launch_failed", "Could not start now. Try again later.");
  }
  return {
    index: item.index,
    sectorId: sector.id,
    sectorName: sector.name,
    processId: process.id,
    processName: process.name,
    mode: item.mode,
    status: result.duplicate ? "reused" : "launched",
    runId: result.run.id,
    runStatus: result.run.status,
    version: result.run.version,
  };
}

export const coordinateSectorProcesses = (ports: CoordinatorPorts) =>
  scoped<BatchInput>({
    name: "coordinate_sector_processes",
    description:
      "Start a durable batch of 1-20 sector processes keyed by batchKey. Each item is authorized independently under the requester's own access; forbidden or missing items fail closed without blocking permitted items.",
    effect: "K2",
    input: batchInput,
    async plan(ctx, input) {
      const payload = await planBatch(ctx, input);
      if ("refused" in payload) return { effect: "K0", destination: { kind: "none" }, payload };
      const runnable = payload.items.filter((i): i is PlannedRunnable => i.kind === "run");
      if (runnable.length === 0) return { effect: "K0", destination: { kind: "none" }, payload };
      return {
        payload,
        preview: {
          title: `Launch ${runnable.length} sector process(es) (batch ${input.batchKey})`,
          body: runnable
            .map(
              (item) =>
                `${item.index}: ${item.sectorName} / ${item.processName} v${item.version} (${item.mode}) ${storableText(short(JSON.stringify(item.input), 500))}`,
            )
            .join("\n"),
        },
      };
    },
    async run(ctx, input, planned) {
      const payload = (planned?.payload as PlannedBatch | undefined) ?? (await planBatch(ctx, input));
      if ("refused" in payload) throw new ToolInputError(payload.refused);
      await coordinatorRequester(ctx);
      const results: BatchResultItem[] = [];
      for (const item of payload.items) {
        const r = await orNull(() => coordinatorRequester(ctx));
        if (!r) {
          results.push(failedResult(item, "not_found", "Not found"));
          continue;
        }
        results.push(
          item.kind === "failed"
            ? item.sectorId && !(await starterSector(ctx, r, item.sectorId))
              ? failedResult(item, "not_found", "Not found")
              : failedResult(item, item.code, item.error)
            : await runPlannedItem(ctx, ports, r, payload.batchKey, item),
        );
      }
      const launched = results.filter((entry) => entry.status === "launched").length;
      const reused = results.filter((entry) => entry.status === "reused").length;
      const failed = results.length - launched - reused;
      return {
        content: JSON.stringify(
          {
            batchKey: payload.batchKey,
            summary: { total: results.length, launched, reused, failed },
            results,
          },
          null,
          2,
        ),
        isError: launched === 0 && reused === 0,
      };
    },
  });
