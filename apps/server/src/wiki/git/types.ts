import type { WikiGitSyncSummary } from "@vanr/contract";
import type { Db } from "@vanr/engine/db";
import type { HttpClient } from "isomorphic-git";
import { z } from "zod";
import type { NetPolicy } from "../../integrations/net";

export const WIKI_GIT_CONNECTOR = "wiki_git" as const;

export const rowIdFor = (workspaceId: string) => `wiki_git:${workspaceId}`;
export const configLabelFor = (version: number) => `Wiki Git Sync v${version}`;

export const WIKI_GIT_LIMITS = {
  maxRepoBytes: 20 * 1024 * 1024,
  maxBlobBytes: 1 * 1024 * 1024,
  maxObjectBytes: 2 * 1024 * 1024,
  maxDecodedBytes: 16 * 1024 * 1024,
  maxObjects: 5_000,
  maxFiles: 500,
  maxPathLength: 240,
  maxDepth: 10,
  maxConflictContentChars: 100_000,
  maxConflicts: 100,
  timeoutMs: 60_000,
} as const;

export type WikiGitLimits = {
  maxRepoBytes: number;
  maxBlobBytes: number;
  maxObjectBytes: number;
  maxDecodedBytes: number;
  maxObjects: number;
  maxFiles: number;
  maxPathLength: number;
  maxDepth: number;
  maxConflictContentChars: number;
  maxConflicts: number;
  timeoutMs: number;
};

export const DEFAULT_GIT_NET_POLICY: NetPolicy = {
  allowPrivate: false,
  allowPlaintext: false,
};

export interface WikiGitTestOverrides {
  httpClient?: HttpClient;
  netPolicy?: NetPolicy;
  limits?: Partial<WikiGitLimits>;
  onAfterFetch?: () => Promise<void>;
  onBeforeCommitWrite?: (tx: Pick<Db, "select" | "update">) => Promise<void>;
  onBeforeTrash?: () => Promise<void>;
  onBeforePush?: () => Promise<void>;
  onBeforeGitUpload?: () => Promise<void>;
  onBeforeFinalize?: () => Promise<void>;
}

export interface ManifestEntry {
  pageId: string;
  slug: string;
  sha256: string;
  localSha256: string;
  remoteSha256: string;
  contentDeflated: string;
}

export interface StoredWikiGitSecret {
  v: 1;
  configVersion: number;
  sealedRemoteUrl: string;
  token: string | null;
  username: string | null;
  branch: string;
  baseDir: string;
  lastCommitSha: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
  lastSync: WikiGitSyncSummary | null;
  conflictPageIds: Record<string, string>;
  manifest: Record<string, ManifestEntry>;
}

const storedConflictSchema = z.object({
  detail: z.string().nullable().optional(),
  kind: z.enum([
    "branch_missing",
    "content",
    "delete_modify",
    "frontmatter_error",
    "path_unsupported",
    "restricted_collision",
  ]),
  localContent: z.string().nullable(),
  path: z.string(),
  remoteContent: z.string().nullable(),
  slug: z.string().nullable(),
  title: z.string(),
});

const storedSummarySchema = z.object({
  at: z.string(),
  commitSha: z.string().nullable(),
  conflicts: z.array(storedConflictSchema),
  created: z.number().int().min(0),
  deleted: z.number().int().min(0),
  pushed: z.number().int().min(0),
  skippedRestricted: z.number().int().min(0),
  status: z.enum(["conflict", "error", "ok"]),
  updated: z.number().int().min(0),
});

export const storedSecretSchema = z.object({
  v: z.literal(1),
  configVersion: z.number().int().min(1).optional(),
  sealedRemoteUrl: z.string().optional(),
  token: z.string().nullable(),
  username: z.string().nullable(),
  branch: z.string(),
  baseDir: z.string(),
  lastCommitSha: z.string().nullable(),
  lastSyncAt: z.string().nullable(),
  lastError: z.string().nullable(),
  lastSync: storedSummarySchema.nullable(),
  conflictPageIds: z.record(z.string(), z.string()).optional(),
  manifest: z.record(
    z.string(),
    z.object({
      pageId: z.string(),
      slug: z.string(),
      sha256: z.string(),
      localSha256: z.string().optional(),
      remoteSha256: z.string().optional(),
      contentDeflated: z.string(),
    }),
  ),
});
