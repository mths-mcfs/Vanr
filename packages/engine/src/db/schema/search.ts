import { sql } from "drizzle-orm";
import { bigserial, customType, index, integer, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { ts } from "./columns";

const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });

export const searchChunks = pgTable(
  "search_chunks",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    /** No FK: the index is derived, and the workspace's rows go away with the workspace purge. */
    workspaceId: text("workspace_id").notNull(),
    sourceKind: text("source_kind").notNull(),
    sourceId: text("source_id").notNull(),
    ordinal: integer("ordinal").notNull(),
    title: text("title").notNull(),
    titleFold: text("title_fold").notNull(),
    text: text("text").notNull(),
    /** portuguese (stemmed) + simple (exact word), from the folded title (weight A) and text. */
    tsv: tsvector("tsv").notNull(),
    url: text("url").notNull(),
    scopeKind: text("scope_kind", { enum: ["workspace", "channel", "private"] }).notNull(),
    channelId: text("channel_id"),
    principals: text("principals").array().notNull().default(sql`'{}'::text[]`),
    authorId: text("author_id"),
    page: integer("page"),
    has: text("has").array().notNull().default(sql`'{}'::text[]`),
    isFacets: text("is_facets").array().notNull().default(sql`'{}'::text[]`),
    mentions: text("mentions").array().notNull().default(sql`'{}'::text[]`),
    untrusted: text("untrusted"),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
    /** `none` never leaves server (private/DM); text hash guards stale writes. */
    embedState: text("embed_state", { enum: ["none", "pending", "working", "done"] })
      .notNull()
      .default("none"),
    embedClaimedAt: ts("embed_claimed_at"),
    textHash: text("text_hash").notNull(),
  },
  (t) => [
    uniqueIndex("search_chunks_source_uq").on(t.sourceKind, t.sourceId, t.ordinal),
    index("search_chunks_workspace_idx").on(t.workspaceId, t.createdAt),
    index("search_chunks_tsv_idx").using("gin", t.tsv),
    index("search_chunks_title_trgm_idx")
      .using("gist", sql`${t.titleFold} gist_trgm_ops`)
      .where(sql`ordinal = 0 and octet_length(title_fold) <= 1000`),
    index("search_chunks_title_trgm_long_idx")
      .using("gin", sql`${t.titleFold} gin_trgm_ops`)
      .where(sql`ordinal = 0 and octet_length(title_fold) > 1000`),
    index("search_chunks_channel_idx").on(t.channelId),
    index("search_chunks_embed_idx").on(t.embedState).where(sql`embed_state in ('pending', 'working')`),
    index("search_chunks_embed_id_idx").on(t.id).where(sql`embed_state in ('pending', 'working')`),
  ],
);
