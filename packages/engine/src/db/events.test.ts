import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { insertDomainEvent, openDb, schema } from "./index";

test("a domain event commits with its transaction, once per dedupe key", async () => {
  const { db, close } = await openDb({ kind: "pglite", dataDir: null });
  try {
    await db.insert(schema.workspaces).values([
      { id: "w1", name: "W1" },
      { id: "w2", name: "W2" },
    ]);
    const event = { workspaceId: "w1", type: "base.row_updated", subjectKind: "row", subjectId: "row_1" };
    const first = await insertDomainEvent(db, { ...event, dedupeKey: "row_1@3", payload: { version: 3 } });
    expect(first).toStartWith("evt_");
    // A retried producer records nothing new; the same key in another workspace is another event.
    expect(await insertDomainEvent(db, { ...event, dedupeKey: "row_1@3" })).toBeNull();
    expect(await insertDomainEvent(db, { ...event, workspaceId: "w2", dedupeKey: "row_1@3" })).toStartWith(
      "evt_",
    );
    // Without a key, every call is its own event.
    expect(await insertDomainEvent(db, event)).not.toBe(await insertDomainEvent(db, event));
    // Rolled back with the change it described.
    await expect(
      db.transaction(async (tx) => {
        await insertDomainEvent(tx, { ...event, dedupeKey: "row_1@4" });
        throw new Error("change failed");
      }),
    ).rejects.toThrow("change failed");
    expect(
      await db.select().from(schema.domainEvents).where(eq(schema.domainEvents.dedupeKey, "row_1@4")),
    ).toEqual([]);
    const [row] = await db
      .select()
      .from(schema.domainEvents)
      .where(eq(schema.domainEvents.id, first ?? ""));
    expect(row).toMatchObject({
      status: "pending",
      attempts: 0,
      untrusted: false,
      deliveredTo: [],
      payload: { version: 3 },
      sectorId: null,
    });
  } finally {
    await close();
  }
});
