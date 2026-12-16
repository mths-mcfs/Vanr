DROP INDEX IF EXISTS "search_chunks_title_trgm_idx";--> statement-breakpoint
CREATE INDEX "search_chunks_title_trgm_idx" ON "search_chunks" USING gist ("title_fold" gist_trgm_ops) WHERE ordinal = 0;
