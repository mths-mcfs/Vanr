import type { DecisionOutcomeRecord, KnowledgeCoverage, SectorMember } from "@vanr/contract";
import { newServer } from "../../../test/app.tsx";
import { sector, seedItems } from "./fixtures.ts";

export const WORKSPACE = "workspace_birchwood";
const W = `/api/v1/workspaces/${WORKSPACE}`;
const AT = "2026-11-14T10:00:00.000Z";

type Answer = { status: number; body: unknown };
const ok = (body: unknown): Answer => ({ status: 200, body });
const fail = (status: number, code: string, message = code): Answer => ({
  status,
  body: { error: { code, message } },
});

const isFaq = (wiki: unknown) =>
  typeof wiki === "object" && wiki !== null && "docKind" in wiki && wiki.docKind === "faq_external";

export function decisionsServer() {
  const server = newServer();
  const state = {
    items: seedItems(),
    sectors: [sector("sec_print", "Print room"), sector("sec_sales", "Sales")],
    members: [] as SectorMember[],
    outcomes: new Map<string, DecisionOutcomeRecord[]>(),
    hashes: new Map<string, string>([["apr_post", "hash_post_1"]]),
    coverage: (query: URLSearchParams): Answer =>
      ok({
        automatic: 12,
        blocked: 2,
        gaps: 6,
        sectorId: query.get("sectorId"),
        total: 20,
        window: query.get("window") === "30d" ? "30d" : "7d",
      } satisfies KnowledgeCoverage),
    resolved: [] as { decisionId: string; body: Record<string, unknown> }[],
    dismissed: [] as { decisionId: string; body: Record<string, unknown> }[],
    batched: [] as Record<string, unknown>[],
  };

  const route = (verb: string, path: string, query: URLSearchParams, body: Record<string, unknown>) => {
    if (verb === "GET" && path === `${W}/sectors`) return ok({ sectors: state.sectors });
    const members = path.match(new RegExp(`^${W}/sectors/([^/]+)/members$`));
    if (verb === "GET" && members)
      return ok({ members: state.members.filter((member) => member.sectorId === members[1]) });
    if (verb === "GET" && path === `${W}/decisions/coverage`) return state.coverage(query);
    if (verb === "GET" && path === `${W}/decisions`) {
      const status = query.get("status");
      const order = query.get("order") === "oldest" ? "oldest" : "newest";
      const urgent = query.get("urgent") === "1" || query.get("urgent") === "true";
      const cutoff = Date.parse(AT) + 24 * 60 * 60 * 1000;
      const rows = state.items
        .filter(
          (row) =>
            (status === null || (status === "open") === (row.status === "pending")) &&
            (query.get("kind") === null || row.kind === query.get("kind")) &&
            (query.get("sectorId") === null || row.sectorId === query.get("sectorId")) &&
            (!urgent ||
              (row.dueAt !== null && Date.parse(row.dueAt) <= cutoff) ||
              (row.kind === "action_approval" && row.status === "pending")),
        )
        .sort((a, b) => {
          const cmp = Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id);
          return order === "oldest" ? cmp : -cmp;
        });
      const after = query.get("cursor");
      const afterIndex = after === null ? -1 : rows.findIndex((row) => row.id === after);
      const rest =
        after === null
          ? rows
          : afterIndex >= 0
            ? rows.slice(afterIndex + 1)
            : rows.filter((row) => (order === "oldest" ? row.id > after : row.id < after));
      const limit = Number(query.get("limit") ?? "50");
      const page = rest.slice(0, limit);
      return ok({ decisions: page, nextCursor: rest.length > limit ? (page.at(-1)?.id ?? null) : null });
    }
    if (verb === "POST" && path === `${W}/decisions/batch-resolve`) {
      state.batched.push(body);
      const rawItems = Array.isArray(body.items) ? (body.items as { id: string; updatedAt: string }[]) : [];
      const outcome = body.outcome === "dismissed" ? "dismissed" : "resolved";
      const choice = typeof body.choice === "string" ? body.choice : "";
      const note = typeof body.note === "string" ? body.note : null;
      const loaded = rawItems
        .map((entry) => ({ entry, row: state.items.find((each) => each.id === entry.id) }))
        .filter((pair) => pair.row !== undefined);
      const kinds = new Set(loaded.map((pair) => pair.row?.kind));
      if (kinds.size > 1) return fail(400, "batch.heterogeneous", "Batch items must share the same kind");
      for (const { row } of loaded) {
        if (row === undefined) continue;
        if (row.effect === "K3") return fail(400, "batch.k3_forbidden", "K3 cannot be resolved in batch");
        const inc =
          typeof row.payload.incidentGroup === "object" && row.payload.incidentGroup !== null
            ? (row.payload.incidentGroup as Record<string, unknown>)
            : null;
        if (
          outcome === "resolved" &&
          (row.payload.errorCode === "process.effect_unknown" ||
            row.payload.bulkRetryAllowed === false ||
            inc?.errorCode === "process.effect_unknown" ||
            inc?.bulkRetryAllowed === false)
        ) {
          return fail(400, "batch.effect_unknown_forbidden", "Unknown effect cannot be retried in batch");
        }
      }
      const resolved = [];
      const failed: { id: string; code: string; message: string }[] = [];
      for (const entry of rawItems) {
        const row = state.items.find((each) => each.id === entry.id);
        if (row === undefined) {
          failed.push({ id: entry.id, code: "not_found", message: "Decision not found" });
          continue;
        }
        if (row.status !== "pending") {
          failed.push({ id: entry.id, code: "decision.already_resolved", message: "Already decided" });
          continue;
        }
        if (row.updatedAt !== entry.updatedAt) {
          failed.push({ id: entry.id, code: "stale", message: "Item changed since load" });
          continue;
        }
        Object.assign(row, {
          status: outcome,
          resolution: { choice: outcome === "dismissed" ? "dismiss" : choice, note },
          resolvedAt: AT,
          resolvedBy: "usr_ana",
        });
        resolved.push(row);
      }
      return ok({ resolved, failed });
    }
    const one = path.match(new RegExp(`^${W}/decisions/([^/]+)(/outcomes|/resolve|/dismiss)?$`));
    if (!one) return null;
    const row = state.items.find((each) => each.id === one[1]);
    if (row === undefined) return fail(404, "not_found", "Decision not found");
    if (verb === "GET" && one[2] === undefined) return ok(row);
    if (verb === "GET" && one[2] === "/outcomes") return ok(state.outcomes.get(row.id) ?? []);
    if (verb !== "POST") return null;
    if (row.status !== "pending") return fail(409, "decision.already_resolved", "Already decided");
    if (one[2] === "/dismiss") {
      state.dismissed.push({ decisionId: row.id, body });
      Object.assign(row, {
        status: "dismissed",
        resolution: { choice: "dismiss", note: typeof body.note === "string" ? body.note : null },
        resolvedAt: AT,
        resolvedBy: "usr_ana",
      });
      return ok(row);
    }
    state.resolved.push({ decisionId: row.id, body });
    const expected = row.approvalId === null ? undefined : state.hashes.get(row.approvalId);
    if (body.choice === "approve" && expected !== undefined && body.payloadHash !== expected)
      return fail(409, "approval.changed", "What would run is not what you saw");
    Object.assign(row, {
      status: "resolved",
      resolution: {
        choice: body.choice,
        note: typeof body.note === "string" ? body.note : null,
        precedentId: body.precedent === undefined ? null : "mem_new",
        wikiPageId: body.wiki === undefined ? null : "pg_new",
        ...(isFaq(body.wiki) && { wikiPromotion: "promoted" as const }),
        ...(body.desk !== undefined && { deskActions: body.desk }),
      },
      resolvedAt: AT,
      resolvedBy: "usr_ana",
    });
    return ok(row);
  };

  const inner = server.inner.fetch;
  server.inner.fetch = async (url, init) => {
    const target = new URL(url, "http://vanr.test");
    let body: Record<string, unknown> = {};
    if (typeof init?.body === "string" && init.body !== "") body = JSON.parse(init.body);
    const answer = route((init?.method ?? "GET").toUpperCase(), target.pathname, target.searchParams, body);
    if (answer === null) return inner(url, init);
    return Response.json(answer.body, { status: answer.status });
  };
  return { server, state };
}
