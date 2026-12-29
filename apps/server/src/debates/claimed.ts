import type { BudgetScope } from "@vanr/core/usage";
import { z } from "zod";
import { type ClaimOutput, release, settle } from "../claims";
import type { AppDeps, CompleteResult } from "../context";
import { log } from "../logger";
import type { DebateRow } from "./types";
import { capScope } from "./visibility";

export const TURN_LEASE_MS = 20 * 60_000;

const recordedAnswer = z.object({ text: z.string(), runId: z.string() });

const recordedSourceTitles = z.object({ sources: z.array(z.string()) });
export function recordedSources(output: ClaimOutput | null): string[] {
  const parsed = recordedSourceTitles.safeParse(output ? JSON.parse(output.content) : null);
  return parsed.success ? parsed.data.sources : [];
}

export function recordedTurn(output: ClaimOutput | null): CompleteResult {
  const parsed = recordedAnswer.safeParse(output ? JSON.parse(output.content) : null);
  return parsed.success
    ? { ok: true, ...parsed.data }
    : { ok: false, code: "failed", error: "The recorded answer of this turn is unreadable" };
}

export async function callClaimed(
  deps: AppDeps,
  row: DebateRow,
  key: string,
  token: string,
  request: () => Promise<{
    seatId: string;
    record?: Record<string, unknown>;
    complete: (scopes: BudgetScope[]) => Promise<CompleteResult>;
  }>,
): Promise<CompleteResult> {
  let result: CompleteResult;
  let agentId = "?";
  let record: Record<string, unknown> = {};
  try {
    const call = await request();
    agentId = call.seatId;
    record = call.record ?? {};
    result = await call.complete(capScope(row));
  } catch (err) {
    await release(deps.db, key, token);
    throw err;
  }
  if (!result.ok) {
    await release(deps.db, key, token);
    return result;
  }
  try {
    await settle(deps.db, key, token, {
      content: JSON.stringify({ ...record, text: result.text, runId: result.runId }),
      isError: false,
    });
  } catch (err) {
    log.warn("debate.turn_record_failed", { debateId: row.id, agentId, err });
    await release(deps.db, key, token).catch(() => {});
  }
  return result;
}
