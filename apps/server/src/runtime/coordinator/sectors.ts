// The Principal Agent's tools that configure sectors: create one, change it, pause and resume it, list and manage its
// grants, and summarize its activity. Each acts with the authority of the person who asked (`coordinatorRequester`),
// read again when it runs, so a role lost while the approval card waited stops it. The rules are sectors.ts's, the same
// as over HTTP: an admin creates a sector, sets its budget, policy, credential and runner, and grants it resources; a
// lead (or an admin) renames it, sets its model and pauses or resumes it.
// Every change to how a sector runs in production (creating it, its budget, policy, credential or runner, pausing,
// resuming, its grants) asks the person first, every time: the plan says `policy: "ask"` and names no rule, so the card
// offers no "always allow" and no remembered rule or reviewer settles it.
import {
  can,
  type SectorExecutionProfile,
  type SectorGrantKind,
  type SectorGrantMode,
  type SectorPatch,
} from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import type { Preview } from "@vanr/engine/effects";
import { isStorable } from "@vanr/engine/props";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { WorkspaceMember } from "../../context";
import { HttpError } from "../../http";
import { sectorChanged } from "../../realtime/signals";
import {
  sectorBudgetInput,
  sectorGrantPolicyInput,
  sectorPolicyInput,
  sectorProfileInput,
} from "../../routes/sectors";
import {
  createSector,
  grantsOf,
  grantToSector,
  pauseSector,
  resumeSector,
  revokeSectorGrant,
  type SectorAccess,
  type SectorRow,
  sectorAccess,
  updateSector,
} from "../../sectors";
import { summarizeSectorActivity } from "../../sectors-summary";
import { type PlannedCall, type ToolContext, ToolInputError, type ToolPlan } from "../tools";
import type { CoordinatorPorts } from "./index";
import { coordinatorRequester, findSector, type Requester, scoped, sectorRef, short, usd } from "./requester";

const { members, sectorGrants } = schema;

/** A refused call: it does nothing, reads as such at the gate, and its refusal comes back from `run`, scoped. */
type Refused = { refused: string };

/** The person as the sector service reads them. */
async function memberFor(ctx: ToolContext, r: Requester): Promise<WorkspaceMember> {
  const [m] = await ctx.deps.db
    .select({ handle: members.handle })
    .from(members)
    .where(and(eq(members.workspaceId, ctx.workspaceId), eq(members.userId, r.userId)));
  if (!m) throw new ToolInputError("Sectors are read only for a person who asked in this conversation.");
  return { workspaceId: ctx.workspaceId, userId: r.userId, role: r.role, handle: m.handle };
}

/** A sector the person may see, with what they may do on it, read now. */
async function accessTo(
  ctx: ToolContext,
  ref: string,
): Promise<{ me: WorkspaceMember; access: SectorAccess }> {
  const r = await coordinatorRequester(ctx);
  const sector = await findSector(ctx, r, ref);
  const me = await memberFor(ctx, r);
  return { me, access: await sectorAccess(ctx.deps.db, me, sector.id) };
}

/** The service's refusal (403, 404, 409) as the tool's, for the person who asked. */
async function service<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    if (err instanceof HttpError && err.status < 500) throw new ToolInputError(err.message);
    throw err;
  }
}

/**
 * A production write's plan: an internal write that asks the person every time, with no rule to remember (`ask`).
 * A lead's own edit (`ask: false`) runs as any internal write. A refusal plans as a read that does nothing.
 */
async function planWrite(
  build: () => Promise<{ payload: unknown; preview: Preview; ask: boolean } | Refused>,
): Promise<ToolPlan> {
  try {
    const out = await build();
    if ("refused" in out) return { effect: "K0", destination: { kind: "none" }, payload: out };
    const plan: ToolPlan = { effect: "K1", destination: { kind: "internal" }, payload: out.payload };
    return { ...plan, preview: out.preview, ...(out.ask ? { policy: "ask" as const } : {}) };
  } catch (err) {
    const refused = err instanceof ToolInputError || (err instanceof HttpError && err.status < 500);
    if (!refused) throw err;
    return { effect: "K0", destination: { kind: "none" }, payload: { refused: (err as Error).message } };
  }
}

/** The payload the call runs under (the approved one), or the refusal it planned. */
function plannedOf<P>(planned: PlannedCall | undefined): P {
  const payload = planned?.payload as P | Refused | undefined;
  if (!payload) throw new ToolInputError("Nothing was planned for this call; ask again.");
  if (typeof payload === "object" && "refused" in payload) throw new ToolInputError(payload.refused);
  return payload as P;
}

const json = (v: unknown) => JSON.stringify(v, null, 2);

const notAdmin = (what: string) => `Only workspace admins ${what}; ask one of them.`;
const notLead = (sector: SectorRow) =>
  `Only ${sector.name}'s leads and workspace admins change it; ask one of them.`;

/** The sector the payload names, read again with the person's authority as it is now. */
async function recheck(ctx: ToolContext, sectorId: string) {
  const { me, access } = await accessTo(ctx, sectorId);
  return { me, access, sector: access.sector };
}

// ---- create_sector ----

const createInput = z
  .object({
    name: z.string().trim().min(1).max(80),
    slug: z.string().max(63).optional(),
    description: z.string().max(2000).optional(),
    budgetPerMonthUsd: sectorBudgetInput.optional(),
    policy: sectorPolicyInput.optional(),
    // A new sector holds no grants yet: its credential and runner come after, with update_sector.
    executionProfile: sectorProfileInput.omit({ credentialId: true, runnerId: true }).optional(),
  })
  .strict()
  .refine(isStorable, { message: "Text with a NUL or a broken character" });

type CreateInput = z.infer<typeof createInput>;

export const createSectorTool = () =>
  scoped<CreateInput>({
    name: "create_sector",
    description:
      "Create a sector of the workspace (admins only): its name, optional slug and description, monthly budget in USD, policy and model settings. Asks the person to approve first. Grant it resources with manage_sector_grant.",
    effect: "K1",
    input: createInput,
    plan: (ctx, input) =>
      planWrite(async () => {
        const r = await coordinatorRequester(ctx);
        if (!can(r.role, "configure")) return { refused: notAdmin("create sectors") };
        return {
          payload: { create: input },
          preview: { title: `Create sector "${input.name}"`, body: json(input) },
          ask: true,
        };
      }),
    async run(ctx, _input, planned) {
      const { create } = plannedOf<{ create: CreateInput }>(planned);
      const r = await coordinatorRequester(ctx);
      if (!can(r.role, "configure")) throw new ToolInputError(notAdmin("create sectors"));
      const row = await service(
        createSector(ctx.deps.db, {
          ...create,
          workspaceId: ctx.workspaceId,
          by: r.userId,
          at: ctx.deps.now(),
        }),
      );
      sectorChanged(ctx.deps, row.workspaceId, row.id);
      return `Created sector ${row.id} · "${row.name}" (${row.slug}).`;
    },
  });

// ---- update_sector ----

const updateInput = z
  .object({
    sector: sectorRef,
    name: z.string().trim().min(1).max(80).optional(),
    description: z.string().max(2000).optional(),
    budgetPerMonthUsd: sectorBudgetInput.optional(),
    policy: sectorPolicyInput.optional(),
    executionProfile: sectorProfileInput.optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).some((k) => k !== "sector"), { message: "Say what to change" })
  .refine(isStorable, { message: "Text with a NUL or a broken character" });

type UpdateInput = z.infer<typeof updateInput>;

/**
 * The fields only an admin sets: what the sector may spend, its rules, and the key, runner and concurrency limit it
 * runs with.
 */
const adminFields = (patch: SectorPatch) =>
  patch.budgetPerMonthUsd !== undefined ||
  patch.policy !== undefined ||
  patch.executionProfile?.credentialId !== undefined ||
  patch.executionProfile?.runnerId !== undefined ||
  patch.executionProfile?.maxConcurrency !== undefined;

/**
 * The profile to send. The service replaces the model, fast model, effort and token cap as sent: a field the call
 * leaves out keeps the sector's current one, so setting only the credential, runner or concurrency limit never clears
 * the model. Admin-only fields (`credentialId`, `runnerId`, `maxConcurrency`) stay out of `kept`: the service
 * preserves them atomically under row lock when omitted, so lead edits neither wipe them nor trip `adminFields`.
 */
function profileFor(current: SectorExecutionProfile, asked: SectorExecutionProfile): SectorExecutionProfile {
  const { model, fastModel, effort, maxTokens } = current;
  const kept: SectorExecutionProfile = { model, fastModel, effort, maxTokens };
  const next = { ...kept, ...asked };
  return Object.fromEntries(
    Object.entries(next).filter(([, v]) => v !== undefined),
  ) as SectorExecutionProfile;
}

type PlannedUpdate = { sectorId: string; patch: SectorPatch };

export const updateSectorTool = () =>
  scoped<UpdateInput>({
    name: "update_sector",
    description:
      "Change a sector (by id or slug): its name, description and model settings (its leads and admins), or its monthly budget, policy, credential, runner and concurrency limit (admins only; these ask the person to approve first). Model settings left out stay as they are.",
    effect: "K1",
    input: updateInput,
    plan: (ctx, input) =>
      planWrite(async () => {
        const { access } = await accessTo(ctx, input.sector);
        const { sector: _ref, ...asked } = input;
        const { sector } = access;
        if (!access.manage) return { refused: notLead(sector) };
        const patch: SectorPatch = { ...asked };
        if (asked.executionProfile)
          patch.executionProfile = profileFor(sector.executionProfile, asked.executionProfile);
        const ask = adminFields(patch);
        if (ask && !access.admin)
          return {
            refused: notAdmin("set a sector's budget, policy, credential, runner and concurrency limit"),
          };
        const payload: PlannedUpdate = { sectorId: sector.id, patch };
        return { payload, preview: { title: `Change sector "${sector.name}"`, body: json(patch) }, ask };
      }),
    async run(ctx, _input, planned) {
      const { sectorId, patch } = plannedOf<PlannedUpdate>(planned);
      const { access, sector } = await recheck(ctx, sectorId);
      if (!access.manage) throw new ToolInputError(notLead(sector));
      if (adminFields(patch) && !access.admin)
        throw new ToolInputError(
          notAdmin("set a sector's budget, policy, credential, runner and concurrency limit"),
        );
      const row = await service(updateSector(ctx.deps.db, access, patch, ctx.deps.now()));
      sectorChanged(ctx.deps, row.workspaceId, row.id);
      return `Changed sector ${row.id} · "${row.name}".`;
    },
  });

// ---- pause_sector / resume_sector ----

type PlannedSwitch = { sectorId: string; reason?: string | null };

const pauseInput = z
  .object({ sector: sectorRef, reason: z.string().trim().max(500).optional() })
  .strict()
  .refine(isStorable, { message: "Text with a NUL or a broken character" });

export const pauseSectorTool = () =>
  scoped<z.infer<typeof pauseInput>>({
    name: "pause_sector",
    description:
      "Pause a sector (by id or slug), its kill switch: nothing in it starts or goes on until it resumes. Its leads and admins; asks the person to approve first.",
    effect: "K1",
    input: pauseInput,
    plan: (ctx, input) =>
      planWrite(async () => {
        const { access } = await accessTo(ctx, input.sector);
        const { sector } = access;
        if (!access.manage) return { refused: notLead(sector) };
        if (sector.status === "paused") return { refused: `${sector.name} is already paused.` };
        const payload: PlannedSwitch = { sectorId: sector.id, reason: input.reason || null };
        return {
          payload,
          preview: { title: `Pause sector "${sector.name}"`, body: input.reason ?? "" },
          ask: true,
        };
      }),
    async run(ctx, _input, planned) {
      const { sectorId, reason } = plannedOf<PlannedSwitch>(planned);
      const { me, access, sector } = await recheck(ctx, sectorId);
      if (!access.manage) throw new ToolInputError(notLead(sector));
      const row = await service(
        pauseSector(ctx.deps.db, access, { by: me.userId, reason: reason ?? null, at: ctx.deps.now() }),
      );
      sectorChanged(ctx.deps, row.workspaceId, row.id);
      return `Paused ${row.name}: nothing in it starts until it resumes.`;
    },
  });

export const resumeSectorTool = () =>
  scoped<{ sector: string }>({
    name: "resume_sector",
    description:
      "Resume a paused sector (by id or slug): its paused process runs go on. Its leads and admins; asks the person to approve first.",
    effect: "K1",
    input: z.object({ sector: sectorRef }).strict(),
    plan: (ctx, input) =>
      planWrite(async () => {
        const { access } = await accessTo(ctx, input.sector);
        const { sector } = access;
        if (!access.manage) return { refused: notLead(sector) };
        if (sector.status === "active") return { refused: `${sector.name} is not paused.` };
        const payload: PlannedSwitch = { sectorId: sector.id };
        return { payload, preview: { title: `Resume sector "${sector.name}"` }, ask: true };
      }),
    async run(ctx, _input, planned) {
      const { sectorId } = plannedOf<PlannedSwitch>(planned);
      const { access, sector } = await recheck(ctx, sectorId);
      if (!access.manage) throw new ToolInputError(notLead(sector));
      const row = await service(resumeSector(ctx.deps.db, access, ctx.deps.now()));
      // Committed: the sector's paused process runs look again now, not at their next check (as the HTTP route).
      await ctx.deps.processes?.resumeSectorPaused(row.workspaceId, row.id);
      sectorChanged(ctx.deps, row.workspaceId, row.id);
      return `Resumed ${row.name}: its paused runs go on.`;
    },
  });

// ---- list_sector_grants ----

export const listSectorGrants = () =>
  scoped<{ sector: string; revoked?: boolean }>({
    name: "list_sector_grants",
    description:
      "List what a sector (by id or slug) is granted: each grant's id, resource kind and id, mode and limits. revoked: true lists the revoked ones too.",
    effect: "K0",
    input: z.object({ sector: sectorRef, revoked: z.boolean().optional() }).strict(),
    async run(ctx, input) {
      const r = await coordinatorRequester(ctx);
      const sector = await findSector(ctx, r, input.sector);
      const rows = await grantsOf(ctx.deps.db, sector, { revoked: input.revoked });
      if (rows.length === 0) return `${sector.name} has no grants.`;
      return rows
        .map((g) => {
          const limits =
            Object.keys(g.policy).length > 0 ? ` · limits ${short(JSON.stringify(g.policy), 300)}` : "";
          const gone = g.revokedAt ? " · revoked" : "";
          return `${g.id} · ${g.resourceKind} ${g.resourceId} · ${g.mode}${limits}${gone}`;
        })
        .join("\n");
    },
  });

// ---- manage_sector_grant ----

const GRANT_KINDS = [
  "connection",
  "credential",
  "data_source",
  "database",
  "mail_connection",
  "runner",
  "runner_folder",
] as const satisfies readonly SectorGrantKind[];

const GRANT_ONLY = ["resourceKind", "resourceId", "mode", "policy"] as const;

/**
 * One flat object, not a union: the providers take a tool's input schema only with a top-level `"type": "object"`,
 * which a discriminated union's `oneOf` lacks. The action's fields are checked here instead.
 */
const grantInput = z
  .object({
    action: z.enum(["grant", "revoke"]),
    sector: sectorRef,
    resourceKind: z.enum(GRANT_KINDS).optional().describe('For "grant": the kind of resource.'),
    resourceId: z.string().min(1).max(1024).optional().describe('For "grant": the resource\'s id.'),
    mode: z.enum(["read", "use", "write"]).optional().describe('For "grant": read, use (default) or write.'),
    policy: sectorGrantPolicyInput.optional().describe('For "grant": limits on how the sector uses it.'),
    grantId: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .describe('For "revoke": the grant\'s id from list_sector_grants.'),
  })
  .strict()
  .superRefine((v, ctx) => {
    const need = (field: string) =>
      ctx.addIssue({ code: "custom", path: [field], message: `"${v.action}" needs ${field}` });
    const refuse = (field: string) =>
      ctx.addIssue({ code: "custom", path: [field], message: `"${v.action}" takes no ${field}` });
    if (v.action === "grant") {
      if (v.resourceKind === undefined) need("resourceKind");
      if (v.resourceId === undefined) need("resourceId");
      if (v.grantId !== undefined) refuse("grantId");
    } else {
      if (v.grantId === undefined) need("grantId");
      for (const field of GRANT_ONLY) if (v[field] !== undefined) refuse(field);
    }
  })
  .refine(isStorable, { message: "Text with a NUL or a broken character" });

type GrantInput = z.infer<typeof grantInput>;
type PlannedGrant = { sectorId: string } & (
  | {
      action: "grant";
      resourceKind: SectorGrantKind;
      resourceId: string;
      mode: SectorGrantMode;
      policy?: Record<string, unknown>;
    }
  | { action: "revoke"; grantId: string }
);

/** The action the input names, with its fields (the schema checked which ones it has). */
function grantAction(input: GrantInput, sectorId: string): PlannedGrant {
  if (input.action === "revoke") return { sectorId, action: "revoke", grantId: input.grantId ?? "" };
  const { resourceKind, resourceId, mode, policy } = input;
  if (!resourceKind || !resourceId) throw new ToolInputError('"grant" needs resourceKind and resourceId');
  return { sectorId, action: "grant", resourceKind, resourceId, mode: mode ?? "use", policy };
}

const NOT_GRANTER = notAdmin("grant and revoke a sector's resources");

export const manageSectorGrant = () =>
  scoped<GrantInput>({
    name: "manage_sector_grant",
    description:
      'Grant a resource to a sector (action "grant": resourceKind, resourceId, mode read/use/write, optional limits) or revoke one of its grants (action "revoke": grantId from list_sector_grants). Admins only; asks the person to approve first.',
    effect: "K1",
    input: grantInput,
    plan: (ctx, input) =>
      planWrite(async () => {
        const { access } = await accessTo(ctx, input.sector);
        const { sector } = access;
        if (!access.admin) return { refused: NOT_GRANTER };
        const payload = grantAction(input, sector.id);
        if (payload.action === "grant") {
          const title = `Grant ${payload.resourceKind} ${payload.resourceId} (${payload.mode}) to ${sector.name}`;
          return { payload, preview: { title, body: payload.policy ? json(payload.policy) : "" }, ask: true };
        }
        const [grant] = await ctx.deps.db
          .select()
          .from(sectorGrants)
          .where(
            and(
              eq(sectorGrants.workspaceId, ctx.workspaceId),
              eq(sectorGrants.sectorId, sector.id),
              eq(sectorGrants.id, payload.grantId),
            ),
          );
        if (!grant)
          return { refused: `Grant ${payload.grantId} not found in ${sector.name}. Use list_sector_grants.` };
        if (grant.revokedAt) return { refused: `Grant ${grant.id} is already revoked.` };
        const title = `Revoke ${grant.resourceKind} ${grant.resourceId} (${grant.mode}) from ${sector.name}`;
        return { payload, preview: { title }, ask: true };
      }),
    async run(ctx, _input, planned) {
      const payload = plannedOf<PlannedGrant>(planned);
      const { me, access, sector } = await recheck(ctx, payload.sectorId);
      if (!access.admin) throw new ToolInputError(NOT_GRANTER);
      const at = ctx.deps.now();
      if (payload.action === "grant") {
        const { resourceKind, resourceId, mode, policy } = payload;
        const row = await service(
          grantToSector(ctx.deps.db, access, { resourceKind, resourceId, mode, policy, by: me.userId, at }),
        );
        sectorChanged(ctx.deps, sector.workspaceId, sector.id);
        return `Granted ${row.resourceKind} ${row.resourceId} (${row.mode}) to ${sector.name}: grant ${row.id}.`;
      }
      const row = await service(
        revokeSectorGrant(ctx.deps.db, access, { grantId: payload.grantId, by: me.userId, at }),
      );
      sectorChanged(ctx.deps, sector.workspaceId, sector.id);
      return `Revoked grant ${row.id} (${row.resourceKind} ${row.resourceId}) from ${sector.name}.`;
    },
  });

// ---- summarize_sector_activity ----

export const summarizeSectorActivityTool = (ports: CoordinatorPorts) =>
  scoped<{ sector?: string; window: "7d" | "30d" }>({
    name: "summarize_sector_activity",
    description:
      "Summarize a sector's activity (by id or slug), or every sector the person may see: runs in progress, runs that succeeded and failed in the last 7 or 30 days, decisions waiting for a person and knowledge coverage. The month's spend and cap show only to whoever may see spend.",
    effect: "K0",
    input: z.object({ sector: sectorRef.optional(), window: z.enum(["7d", "30d"]).default("7d") }).strict(),
    async run(ctx, input) {
      const r = await coordinatorRequester(ctx);
      const sectorId = input.sector ? (await findSector(ctx, r, input.sector)).id : undefined;
      const me = await memberFor(ctx, r);
      const rows = await service(
        summarizeSectorActivity(ctx.deps.db, ports, me, {
          sectorId,
          window: input.window,
          at: ctx.deps.now(),
        }),
      );
      if (rows.length === 0) return "No sectors you can see.";
      return rows
        .map((s) => {
          const state =
            s.status === "paused"
              ? `paused${s.pausedReason ? `: ${short(s.pausedReason, 200)}` : ""}`
              : "active";
          const c = s.coverage;
          const parts = [
            `${s.sectorId} · "${s.name}" (${s.slug})`,
            state,
            `${s.activeRuns} runs in progress`,
            `last ${input.window}: ${s.succeeded} succeeded, ${s.failed} failed`,
            `${s.pendingDecisions}${s.pendingDecisionsMore ? "+" : ""} decisions waiting`,
            `coverage ${c.automatic}/${c.total} automatic, ${c.blocked} blocked, ${c.gaps} knowledge gaps`,
          ];
          if (s.spendUsd !== undefined)
            parts.push(
              s.capUsd === null || s.capUsd === undefined
                ? `${usd(s.spendUsd)} spent this month, no cap`
                : `${usd(s.spendUsd)} of ${usd(s.capUsd)} spent this month`,
            );
          return parts.join(" · ");
        })
        .join("\n");
    },
  });

/** The sector configuration tools, over the ports the server binds. */
export function sectorCoordinatorTools(ports: CoordinatorPorts) {
  return [
    createSectorTool(),
    updateSectorTool(),
    pauseSectorTool(),
    resumeSectorTool(),
    listSectorGrants(),
    manageSectorGrant(),
    summarizeSectorActivityTool(ports),
  ];
}
