import { wikiCollabUrl as collabUrl } from "@vanr/client";
import { WIKI_EDITOR_SCHEMA_VERSION } from "@vanr/engine";
import type { SocketSource } from "./connection.ts";

export function wikiCollabUrl(
  source: SocketSource,
  workspaceId: string,
  schemaVersion = WIKI_EDITOR_SCHEMA_VERSION,
): string {
  return collabUrl(source.baseUrl, workspaceId, schemaVersion);
}

export const wikiDocumentName = (workspaceId: string, slug: string) => `wiki/${workspaceId}/${slug}`;

export const WIKI_CLOSE = {
  sessionEnded: 4401,
  revoked: 4403,
  readOnly: 4409,
  outOfSync: 4412,
  tooLarge: 4413,
  OUTDATED_SCHEMA: 4414,
} as const;
