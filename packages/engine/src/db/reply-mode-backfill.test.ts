// The reply-mode backfill (0011) over a database migrated up to the migration before it: an agent that answered
// without a mention keeps doing so, in a channel and in its DM; every other membership, and a new one, mentions.
import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { MIGRATIONS_DIR, schema } from "./index";

const BACKFILL = "0012_reply_mode_backfill";

/** The migrations folder without the backfill and everything after it. */
function before(dir: string): void {
  cpSync(MIGRATIONS_DIR, dir, { recursive: true });
  const path = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(path, "utf8")) as { entries: { idx: number; tag: string }[] };
  const at = journal.entries.findIndex((e) => e.tag === BACKFILL);
  expect(at).toBeGreaterThan(0);
  for (const e of journal.entries.slice(at)) rmSync(join(dir, `${e.tag}.sql`));
  journal.entries = journal.entries.slice(0, at);
  writeFileSync(path, JSON.stringify(journal));
}

test("the backfill turns the legacy auto answer into the auto mode, and a new membership mentions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vanr-backfill-"));
  const client = new PGlite({ extensions: { pg_trgm } });
  try {
    before(dir);
    const db = drizzle({ client, schema });
    await migrate(db, { migrationsFolder: dir });
    const { channels, channelMemberships } = schema;
    // Plain SQL: today's schema has columns these tables only gain in later migrations.
    await client.exec(`
      insert into workspaces (id, name) values ('w', 'Garage');
      insert into agents (id, workspace_id, name, handle, model, owner_user_id, appearance) values
        ('lia', 'w', 'lia', 'lia', 'claude-haiku-5-5', 'u', '{"color":"blue","eyes":"dot","adornment":"none"}'),
        ('rui', 'w', 'rui', 'rui', 'claude-haiku-5-5', 'u', '{"color":"blue","eyes":"dot","adornment":"none"}');
      insert into channels (id, workspace_id, name) values ('general', 'w', 'general');
      insert into channels (id, workspace_id, name, kind, visibility, dm_key) values ('dm', 'w', 'dm', 'dm', 'private', 'lia:u');`);
    await db.insert(channelMemberships).values([
      // Answering every message in #general, and in its DM (the DM always wrote the old flag on).
      { channelId: "general", memberType: "agent", memberId: "lia", autoAnswer: true },
      { channelId: "dm", memberType: "agent", memberId: "lia", autoAnswer: true },
      // Mention only.
      { channelId: "general", memberType: "agent", memberId: "rui", autoAnswer: false },
      // A person never has a mode of their own, whatever the flag says.
      { channelId: "general", memberType: "person", memberId: "u", autoAnswer: true },
    ]);

    await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
    const mode = async (channelId: string, memberId: string) =>
      (
        await db
          .select({ mode: channelMemberships.replyMode })
          .from(channelMemberships)
          .where(and(eq(channelMemberships.channelId, channelId), eq(channelMemberships.memberId, memberId)))
      )[0]?.mode;
    expect(await mode("general", "lia")).toBe("auto");
    expect(await mode("dm", "lia")).toBe("auto");
    expect(await mode("general", "rui")).toBe("mention");
    expect(await mode("general", "u")).toBe("mention");

    // A channel made after the migration: the agent joins mentioning.
    await db.insert(channels).values({ id: "shop", workspaceId: "w", name: "shop" });
    await db.insert(channelMemberships).values({ channelId: "shop", memberType: "agent", memberId: "rui" });
    expect(await mode("shop", "rui")).toBe("mention");
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
