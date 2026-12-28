// Durable single-instance effect claims (`effect_keys`): process-prefixed tokens let a new process reclaim crashed holds immediately.
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, isNull } from "drizzle-orm";
import type { AppDeps } from "./context";

const { effectKeys } = schema;

type Db = AppDeps["db"];
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const PROCESS = newId("proc");

export type ClaimOutput = { content: string; isError: boolean };

export type Claim =
  | { token: string }
  | { done: ClaimOutput | null }
  | "held";

export async function claim(
  db: Db | Tx,
  input: {
    key: string;
    workspaceId: string;
    tool: string;
    leaseMs: number;
    now: Date;
  },
): Promise<Claim> {
  const { key, now } = input;
  const [prior] = await db.select().from(effectKeys).where(eq(effectKeys.key, key));
  if (prior?.status === "done") return { done: prior.output ?? null };
  if (prior && live(prior.runId, prior.createdAt, input.leaseMs, now)) return "held";
  const token = `${PROCESS}.${newId("clm")}`;
  if (!prior) {
    const [fresh] = await db
      .insert(effectKeys)
      .values({
        key,
        workspaceId: input.workspaceId,
        tool: input.tool,
        runId: token,
        status: "pending",
        createdAt: now,
      })
      .onConflictDoNothing()
      .returning({ key: effectKeys.key });
    return fresh ? { token } : "held";
  }
  const [taken] = await db
    .update(effectKeys)
    .set({ runId: token, status: "pending", output: null, createdAt: now })
    .where(and(eq(effectKeys.key, key), eq(effectKeys.status, prior.status), sameToken(prior.runId)))
    .returning({ key: effectKeys.key });
  return taken ? { token } : "held";
}

export async function settle(db: Db | Tx, key: string, token: string, output: ClaimOutput): Promise<void> {
  await db
    .update(effectKeys)
    .set({ status: "done", output })
    .where(and(eq(effectKeys.key, key), eq(effectKeys.runId, token)));
}

export async function release(db: Db | Tx, key: string, token: string): Promise<void> {
  await db.delete(effectKeys).where(and(eq(effectKeys.key, key), eq(effectKeys.runId, token)));
}

export async function forget(db: Db | Tx, key: string): Promise<void> {
  await db.delete(effectKeys).where(eq(effectKeys.key, key));
}

function live(token: string | null, at: Date, leaseMs: number, now: Date): boolean {
  return !!token?.startsWith(`${PROCESS}.`) && now.getTime() - at.getTime() < leaseMs;
}

const sameToken = (token: string | null) =>
  token === null ? isNull(effectKeys.runId) : eq(effectKeys.runId, token);
