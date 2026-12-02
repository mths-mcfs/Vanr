// The conversation's routes that aren't about one message: the recap with sources (recap.ts) and the agent's draft
// that only the person who asked sees (drafts.ts).
import type { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../context";
import { discardDraft, myDrafts, postDraft } from "../drafts";
import { param, readJson } from "../http";
import { recapConversation } from "../recap";
import { requireMember, WORKSPACE } from "../workspace-scope";

/** The same cap as a message's text (routes/chat.ts). */
const MAX_BODY = 20_000;

export function registerConversation(app: Hono<AppEnv>) {
  app.post(`${WORKSPACE}/channels/:channelId/recap`, async (c) => {
    const me = requireMember(c);
    const input = await readJson(c, z.object({ threadId: z.string().min(1).max(64).optional() }).strict());
    return c.json(
      await recapConversation(c.get("deps"), me, {
        channelId: param(c, "channelId"),
        threadId: input.threadId,
      }),
    );
  });

  app.get(`${WORKSPACE}/channels/:channelId/drafts`, async (c) => {
    const me = requireMember(c);
    return c.json({ drafts: await myDrafts(c.get("deps"), me, param(c, "channelId")) }, 200, {
      "cache-control": "private, no-store",
    });
  });

  app.post(`${WORKSPACE}/drafts/:draftId/post`, async (c) => {
    const me = requireMember(c);
    const input = await readJson(c, z.object({ body: z.string().max(MAX_BODY).optional() }).strict());
    return c.json(await postDraft(c.get("deps"), me, param(c, "draftId"), input.body));
  });

  app.post(`${WORKSPACE}/drafts/:draftId/discard`, async (c) => {
    const me = requireMember(c);
    await discardDraft(c.get("deps"), me, param(c, "draftId"));
    return c.body(null, 204);
  });
}
