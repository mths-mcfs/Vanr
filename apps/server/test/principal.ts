import { type Db, schema } from "@vanr/engine/db";
import { and, eq, isNull, ne } from "drizzle-orm";
import type { AgentRow } from "../src/agents";

const { agents } = schema;

export type AgentValues = Omit<typeof agents.$inferInsert, "isPrimary">;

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
