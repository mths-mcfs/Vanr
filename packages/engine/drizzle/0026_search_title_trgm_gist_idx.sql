DROP INDEX IF EXISTS "search_chunks_title_trgm_idx";--> statement-breakpoint
CREATE INDEX "search_chunks_title_trgm_idx" ON "search_chunks" USING gist ("title_fold" gist_trgm_ops) WHERE ordinal = 0 and octet_length(title_fold) <= 1000;--> statement-breakpoint
CREATE INDEX "search_chunks_title_trgm_long_idx" ON "search_chunks" USING gin ("title_fold" gin_trgm_ops) WHERE ordinal = 0 and octet_length(title_fold) > 1000;
