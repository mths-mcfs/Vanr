// ACL-safe task links (Wiki pages, Bases, Base rows, http/https URLs) over HTTP.
import type { IssueLinkInput, IssueLinkKind } from "@vanr/contract";
import type { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../context";
import { param, readJson } from "../http";
import { createIssueLink, deleteIssueLink, listIssueLinks } from "../project-links";
import { requireMember, WORKSPACE } from "../workspace-scope";

const LINKS = `${WORKSPACE}/issues/:issueId/links`;
const LINK = `${LINKS}/:linkId`;

const id64 = z.string().min(1).max(64);
const LINK_KINDS = ["wiki_page", "base_row", "base", "url"] as const satisfies readonly IssueLinkKind[];

const linkMetaSchema = z
  .object({
    slug: z.string().trim().max(200).optional(),
    databaseId: id64.optional(),
    tableId: id64.optional(),
  })
  .strict();

const createLinkBody = z
  .object({
    targetKind: z.enum(LINK_KINDS),
    targetId: id64.nullable().optional(),
    targetMeta: linkMetaSchema.nullable().optional(),
    label: z.string().trim().max(200).nullable().optional(),
    url: z.string().trim().max(2000).nullable().optional(),
  })
  .strict() satisfies z.ZodType<IssueLinkInput>;

export function registerProjectLinks(app: Hono<AppEnv>) {
  app.get(LINKS, async (c) => {
    const me = requireMember(c);
    const links = await listIssueLinks(c.get("deps").db, me, param(c, "issueId"));
    return c.json({ links });
  });

  app.post(LINKS, async (c) => {
    const me = requireMember(c);
    const input = await readJson(c, createLinkBody);
    const { link, created } = await createIssueLink(c.get("deps"), me, param(c, "issueId"), input);
    return c.json({ link }, created ? 201 : 200);
  });

  app.delete(LINK, async (c) => {
    const me = requireMember(c);
    await deleteIssueLink(c.get("deps"), me, param(c, "issueId"), param(c, "linkId"));
    return c.body(null, 204);
  });
}
