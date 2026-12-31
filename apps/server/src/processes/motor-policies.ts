import type { EffectClass } from "@vanr/contract";
import type { ProcessSpec, ProcessStep } from "@vanr/core/process-spec";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { canReadPage, type WikiViewer } from "../wiki/access";
import {
  hasActiveOfficialSql,
  officialColumns,
  officialDocKindIs,
  officialRev,
  officialRevisionJoinOn,
  officialSectorScope,
  parsePolicySpec,
} from "../wiki/wiki";
import type { EffectStep, MotorConfig, RunRow, Scope, StepRow } from "./motor-ports";
import { readStepRisk, stepOf } from "./motor-ports";
import type { Tx } from "./service";
import { appliesToTool, type EffectContext, type Provenance, riskOf, type ScopedPolicy } from "./simulate";

const {
  knowledgePages,
  sectorGrants,
  connections,
  mailConnections,
  pluginInstallations,
  runners: runnerRows,
  domainEvents,
  routineExecutions,
} = schema;
async function scoped(
  db: Db,
  workspaceId: string,
  rows: { id: string; spec: unknown; access: Parameters<typeof canReadPage>[2]["access"] }[],
  viewer: WikiViewer | null,
): Promise<ScopedPolicy[]> {
  const out: ScopedPolicy[] = [];
  for (const r of rows) {
    const readable = viewer
      ? await canReadPage(db, viewer, { workspaceId, access: r.access ?? null })
      : r.access == null;
    out.push({ id: r.id, spec: r.spec ?? null, ...(readable ? {} : { restricted: true }) });
  }
  return out;
}

export const officialPolicyIn = (scope: Scope) =>
  and(
    eq(knowledgePages.workspaceId, scope.workspaceId),
    hasActiveOfficialSql(),
    officialDocKindIs("policy"),
    isNull(knowledgePages.deletedAt),
    officialSectorScope(scope.sectorId),
  );

export async function policiesFor(
  db: Db,
  scope: Scope,
  spec: ProcessSpec,
  viewer: WikiViewer | null,
): Promise<ScopedPolicy[]> {
  const ids = spec.steps.flatMap((s) => (s.kind === "business_ci" ? s.config.policyPageIds : []));
  return policiesById(db, scope, ids, viewer);
}

export async function policiesById(
  db: Db,
  scope: Scope,
  ids: readonly string[],
  viewer: WikiViewer | null,
): Promise<ScopedPolicy[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .select({ id: knowledgePages.id, spec: officialColumns.policySpec, access: knowledgePages.access })
    .from(knowledgePages)
    .leftJoin(officialRev, officialRevisionJoinOn())
    .where(and(officialPolicyIn(scope), inArray(knowledgePages.id, [...new Set(ids)])));
  return scoped(
    db,
    scope.workspaceId,
    rows.map((r) => ({ ...r, spec: parsePolicySpec(r.spec) })),
    viewer,
  );
}

export const effectTools = (spec: ProcessSpec) =>
  spec.steps.flatMap((s) =>
    s.kind === "connector_action"
      ? [`${s.config.service}.${s.config.action}`]
      : s.kind === "mutate_workspace"
        ? [`workspace.${s.config.target}.${s.config.operation}`]
        : s.kind === "browser_task"
          ? [`browser.${s.config.action}`]
          : [],
  );

export async function toolPoliciesFor(
  db: Db,
  scope: Scope,
  tools: readonly string[],
  viewer: WikiViewer | null,
): Promise<ScopedPolicy[]> {
  if (tools.length === 0) return [];
  const rows = await db
    .select({ id: knowledgePages.id, spec: officialColumns.policySpec, access: knowledgePages.access })
    .from(knowledgePages)
    .leftJoin(officialRev, officialRevisionJoinOn())
    .where(
      and(
        officialPolicyIn(scope),
        or(
          ...tools.map(
            (t) => sql`${officialColumns.policySpec}->'appliesTo'->'tools' @> ${JSON.stringify([t])}::jsonb`,
          ),
        ),
      ),
    );
  const policies = await scoped(
    db,
    scope.workspaceId,
    rows.map((r) => ({ ...r, spec: parsePolicySpec(r.spec) })),
    viewer,
  );
  return policies.filter((p) => tools.some((t) => appliesToTool(p, t)));
}

export async function allowedServicesFor(db: Db, scope: Scope): Promise<string[]> {
  const live = (kind: "connection" | "mail_connection" | "runner" | "plugin") =>
    and(
      eq(sectorGrants.workspaceId, scope.workspaceId),
      eq(sectorGrants.sectorId, scope.sectorId),
      eq(sectorGrants.resourceKind, kind),
      inArray(sectorGrants.mode, ["use", "write"]),
      isNull(sectorGrants.revokedAt),
    );
  const rows = await db
    .select({ connector: connections.connector })
    .from(sectorGrants)
    .innerJoin(
      connections,
      and(eq(connections.id, sectorGrants.resourceId), eq(connections.workspaceId, sectorGrants.workspaceId)),
    )
    .where(and(live("connection"), isNull(connections.revokedAt)));
  const mailboxes = await db
    .select({ id: mailConnections.id })
    .from(sectorGrants)
    .innerJoin(
      mailConnections,
      and(
        eq(mailConnections.id, sectorGrants.resourceId),
        eq(mailConnections.workspaceId, sectorGrants.workspaceId),
      ),
    )
    .where(live("mail_connection"));
  const machines = await db
    .select({ id: runnerRows.id })
    .from(sectorGrants)
    .innerJoin(
      runnerRows,
      and(eq(runnerRows.id, sectorGrants.resourceId), eq(runnerRows.workspaceId, sectorGrants.workspaceId)),
    )
    .where(and(live("runner"), isNull(runnerRows.revokedAt), isNull(runnerRows.removedAt)));
  const plugins = await db
    .select({ id: pluginInstallations.id })
    .from(sectorGrants)
    .innerJoin(
      pluginInstallations,
      and(
        eq(pluginInstallations.id, sectorGrants.resourceId),
        eq(pluginInstallations.workspaceId, sectorGrants.workspaceId),
      ),
    )
    .where(
      and(
        live("plugin"),
        eq(pluginInstallations.status, "active"),
        isNull(pluginInstallations.uninstalledAt),
      ),
    );
  return [
    ...new Set([
      ...rows.map((r) => r.connector),
      ...mailboxes.map((m) => `mail:${m.id}`),
      ...machines.map((m) => `runner:${m.id}`),
      ...plugins.map((p) => `plugin:${p.id}`),
    ]),
  ];
}

export async function provenanceOf(db: Db | Tx, run: RunRow): Promise<Provenance> {
  if (run.trigger === "desk") return { untrusted: true, source: "desk" };
  if (run.sourceEventId) {
    const [event] = await db
      .select({ untrusted: domainEvents.untrusted, source: domainEvents.source, type: domainEvents.type })
      .from(domainEvents)
      .where(and(eq(domainEvents.workspaceId, run.workspaceId), eq(domainEvents.id, run.sourceEventId)));
    if (!event) return { untrusted: true, source: "a deleted event" };
    if (event.untrusted) return { untrusted: true, source: event.source ?? `event ${event.type}` };
  }
  if (run.routineExecutionId) {
    const [fire] = await db
      .select({ trigger: routineExecutions.trigger, payload: routineExecutions.payload })
      .from(routineExecutions)
      .where(eq(routineExecutions.id, run.routineExecutionId));
    if (!fire) return { untrusted: true, source: "a deleted routine" };
    if (fire.trigger === "webhook" || fire.trigger === "email")
      return { untrusted: true, source: `routine ${fire.trigger}` };
    if (fire.payload?.untrusted) return { untrusted: true, source: fire.payload.untrusted };
  }
  return { untrusted: false, source: null };
}

export async function riskBefore(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  spec: ProcessSpec,
  latest: Map<string, StepRow>,
) {
  const succeededRows = [...latest.values()].filter((r) => r.status === "succeeded");
  const done = succeededRows.map((r) => stepOf(spec, r.stepId)).filter((s): s is ProcessStep => s !== null);
  const classes = new Map<string, EffectClass | null>();
  for (const s of done)
    if (s.kind === "connector_action") classes.set(s.id, await serverClassOf(cfg, run, s));
  const risk = riskOf({ trigger: run.trigger, ...(await provenanceOf(deps.db, run)) }, done, (s) => ({
    serverEffect: classes.get(s.id) ?? null,
  }));
  for (const r of succeededRows) {
    const meta = readStepRisk(r.output);
    if (!meta) continue;
    if (meta.readExternal) {
      const sources = meta.sources?.length ? meta.sources : [`${r.kind} ${r.stepId}`];
      for (const src of sources) risk.raise({ flag: "A", source: src });
    }
    if (meta.readPrivate) {
      risk.raise({ flag: "B", source: `${r.kind} ${r.stepId}` });
    }
    if (meta.externalEffect) {
      risk.raise({ flag: "C", source: `${r.kind} ${r.stepId}` });
    }
  }
  return risk;
}
async function serverClassOf(
  cfg: MotorConfig,
  run: RunRow,
  step: Extract<ProcessStep, { kind: "connector_action" }>,
): Promise<EffectClass | null> {
  const { service, action } = step.config;
  return (
    (await cfg.effects?.classify?.({
      workspaceId: run.workspaceId,
      sectorId: run.sectorId,
      service,
      action,
    })) ?? null
  );
}

export async function effectContextFor(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  step: EffectStep,
  resolvedInput?: Record<string, unknown>,
): Promise<EffectContext> {
  const port = cfg.effects;
  const resolved = resolvedInput !== undefined ? { resolvedInput } : {};
  const where = { workspaceId: run.workspaceId, sectorId: run.sectorId };
  if (step.kind === "connector_action" && step.config.service.startsWith("plugin:")) {
    const snap = port?.pluginSnapshot
      ? await port.pluginSnapshot({
          ...where,
          service: step.config.service,
          action: step.config.action,
        })
      : null;
    if (!snap) {
      return { serverEffect: null, destinationAllowed: false, policy: null, ...resolved };
    }
    return {
      serverEffect: snap.effect,
      destinationAllowed: snap.destinationAllowed,
      policy: snap.approval,
      pluginManifestHash: snap.manifestHash,
      pluginAccess: snap.access,
      pluginEffect: snap.effect,
      ...resolved,
    };
  }
  const tool =
    step.kind === "connector_action"
      ? `${step.config.service}.${step.config.action}`
      : `workspace.${step.config.target}.${step.config.operation}`;
  const policy = (await port?.approval?.({ ...where, tool })) ?? null;
  if (step.kind !== "connector_action") return { destinationAllowed: true, policy, ...resolved };
  const { service } = step.config;
  const serverEffect = await serverClassOf(cfg, run, step);
  const granted = (await allowedServicesFor(deps.db, where)).includes(service);
  const destinationAllowed =
    granted &&
    (port?.destinationAllowed
      ? await port.destinationAllowed({ ...where, service, input: resolvedInput ?? step.config.input ?? {} })
      : true);
  return { serverEffect, destinationAllowed, policy, ...resolved };
}
