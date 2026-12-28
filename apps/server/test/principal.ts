// A workspace has one agent, its Principal Agent (migration 0021). Helpers archive any active agent first so the new row becomes principal.
import { type Db, schema } from "@vanr/engine/db";
import { and, eq, isNull, ne } from "drizzle-orm";
import type { AgentRow } from "../src/agents";

const { agents } = schema;

export type AgentValues = Omit<typeof agents.$inferInsert, "isPrimary">;

/**
 * Makes `values` the workspace's one agent, its Principal Agent, and returns its row. An archived row (`archivedAt`
 * set) is only inserted: it never was the Principal, and the active one stays.
 */
export async function swapPrincipal(db: Db, values: AgentValues): Promise<AgentRow> {
  if (values.archivedAt) {
    const [row] = await db.insert(agents).values(values).returning();
    if (!row) throw new Error("agent insert returned nothing");
    return row;
  }
  return db.transaction(async (tx) => {
    await tx
      .update(agents)
      .set({ archivedAt: new Date(), isPrimary: false })
      .where(and(eq(agents.workspaceId, values.workspaceId), isNull(agents.archivedAt)));
    const [row] = await tx
      .insert(agents)
      .values({ ...values, isPrimary: true })
      .returning();
    if (!row) throw new Error("agent insert returned nothing");
    return row;
  });
}

/** Makes an agent that a later `swapPrincipal` archived the workspace's Principal Agent again. */
export async function reinstatePrincipal(db: Db, agentId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx.select().from(agents).where(eq(agents.id, agentId));
    if (!row) throw new Error(`no agent ${agentId}`);
    await tx
      .update(agents)
      .set({ archivedAt: new Date(), isPrimary: false })
      .where(and(eq(agents.workspaceId, row.workspaceId), isNull(agents.archivedAt), ne(agents.id, agentId)));
    await tx.update(agents).set({ archivedAt: null, isPrimary: true }).where(eq(agents.id, agentId));
  });
}
