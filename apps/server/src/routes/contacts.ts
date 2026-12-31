import { DESK_PLATFORMS } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import type { Hono } from "hono";
import { z } from "zod";
import { eraseDeskContact, eraseDeskConversation } from "../contacts/erasure";
import {
  confirmContactMerge,
  detectContactMergeSuggestions,
  revertContactMerge,
  suggestContactMerge,
} from "../contacts/merge";
import {
  addDeskContactIdentity,
  createDeskContact,
  getDeskContact,
  listDeskContacts,
  updateDeskContact,
} from "../contacts/service";
import type { AppDeps, AppEnv, Ctx, WorkspaceMember } from "../context";
import { param, readJson, readQuery } from "../http";
import { requireMember, requirePermission, WORKSPACE } from "../workspace-scope";

const s = (max: number, min = 1) => z.string().trim().min(min).max(max);

const listContactsQuery = z.object({
  q: z.string().trim().max(200).optional(),
  baseRowId: s(80).optional(),
  cursor: z.string().trim().min(1).max(256).optional(),
  limit: z
    .string()
    .trim()
    .regex(/^-?\d+$/)
    .transform((v) => Number(v))
    .refine((v) => Number.isSafeInteger(v))
    .optional(),
});

const identityBody = z
  .object({
    platform: z.enum(DESK_PLATFORMS),
    identityKind: z.enum(schema.DESK_CONTACT_IDENTITY_KINDS),
    value: z.string().trim().min(1).max(320),
    verified: z.boolean().optional(),
    bridgeId: s(80).nullable().optional(),
  })
  .strict();

const createContactBody = z
  .object({
    displayName: z.string().trim().max(200).nullable().optional(),
    notes: z.string().max(4000).nullable().optional(),
    baseRowId: s(80).nullable().optional(),
    identities: z.array(identityBody).max(20).optional(),
  })
  .strict();

const updateContactBody = z
  .object({
    displayName: z.string().trim().max(200).nullable().optional(),
    notes: z.string().max(4000).nullable().optional(),
    baseRowId: s(80).nullable().optional(),
  })
  .strict();

const mergeBody = z
  .object({
    mode: z.enum(["merge", "suggest"]).default("merge"),
    sourceContactId: s(80),
    targetContactId: s(80),
    mergeId: s(80).optional(),
    reason: z.string().trim().min(1).max(500).optional(),
    matchKey: z.string().trim().min(1).max(300).nullable().optional(),
  })
  .strict()
  .refine((v) => v.mode !== "suggest" || Boolean(v.reason), {
    message: "Reason is required for merge suggestions",
    path: ["reason"],
  })
  .refine((v) => v.sourceContactId !== v.targetContactId, {
    message: "Source and target contacts must differ",
    path: ["targetContactId"],
  });

export function registerDeskContacts(app: Hono<AppEnv>) {
  const K = `${WORKSPACE}/desk/contacts`;
  type RouteFn = (d: AppDeps, me: WorkspaceMember, c: Ctx) => Promise<Response>;
  const adm = (fn: RouteFn) => (c: Ctx) => fn(c.get("deps"), requirePermission(c, "configure"), c);
  const mem = (fn: RouteFn) => (c: Ctx) => fn(c.get("deps"), requireMember(c), c);

  app.get(
    K,
    mem(async (d, me, c) => c.json(await listDeskContacts(d, me, readQuery(c, listContactsQuery)))),
  );
  app.post(
    K,
    adm(async (d, me, c) =>
      c.json({ contact: await createDeskContact(d, me, await readJson(c, createContactBody)) }, 201),
    ),
  );
  app.get(
    `${K}/merge-suggestions`,
    mem(async (d, me, c) => c.json({ suggestions: await detectContactMergeSuggestions(d, me) })),
  );
  app.post(
    `${K}/merges`,
    adm(async (d, me, c) => {
      const body = await readJson(c, mergeBody);
      if (body.mode === "suggest") {
        const merge = await suggestContactMerge(d, me, {
          sourceContactId: body.sourceContactId,
          targetContactId: body.targetContactId,
          reason: body.reason ?? "",
          matchKey: body.matchKey,
        });
        return c.json({ merge }, 201);
      }
      const merge = await confirmContactMerge(d, me, {
        sourceContactId: body.sourceContactId,
        targetContactId: body.targetContactId,
        mergeId: body.mergeId,
        reason: body.reason,
      });
      return c.json({ merge });
    }),
  );
  app.post(
    `${K}/merges/:mergeId/revert`,
    adm(async (d, me, c) => c.json({ merge: await revertContactMerge(d, me, param(c, "mergeId")) })),
  );
  app.get(
    `${K}/:contactId`,
    mem(async (d, me, c) => c.json({ contact: await getDeskContact(d, me, param(c, "contactId")) })),
  );
  app.patch(
    `${K}/:contactId`,
    mem(async (d, me, c) =>
      c.json({
        contact: await updateDeskContact(d, me, param(c, "contactId"), await readJson(c, updateContactBody)),
      }),
    ),
  );
  app.post(
    `${K}/:contactId/identities`,
    mem(async (d, me, c) =>
      c.json(
        {
          identity: await addDeskContactIdentity(
            d,
            me,
            param(c, "contactId"),
            await readJson(c, identityBody),
          ),
        },
        201,
      ),
    ),
  );
  app.delete(
    `${K}/:contactId`,
    adm(async (d, me, c) => c.json(await eraseDeskContact(d, me, param(c, "contactId")))),
  );
  app.delete(
    `${WORKSPACE}/desk/conversations/:conversationId`,
    adm(async (d, me, c) => c.json(await eraseDeskConversation(d, me, param(c, "conversationId")))),
  );
}
