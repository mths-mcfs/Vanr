import type { ActorRef } from "@vanr/contract";
import type { Props } from "@vanr/core/props";
import { schema } from "@vanr/engine/db";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { AppDeps } from "../context";
import type { ActionRow, Undoer } from "../control";
import { HttpError } from "../http";
import { type BaseViewer, readableTableById } from "./access";
import { type TableRow, type Tx, tableIn } from "./core";
import { rewriteRows } from "./write";

const { reversibleActions, dbRows } = schema;

const gone = () => new HttpError(409, "action.gone", "The database no longer exists");
const changed = (message: string) => new HttpError(409, "action.changed_since", message);
const person = (userId: string): ActorRef => ({ type: "person", id: userId });

const actorSchema = z.object({ type: z.enum(["person", "agent"]), id: z.string() });
const propsSchema = z.record(
  z.string(),
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.array(z.string()),
    z.object({ start: z.string(), end: z.string().optional() }),
    actorSchema,
    z.array(actorSchema),
    z.null(),
  ]),
);
const params = z.object({
  tableId: z.string(),
  created: z.array(z.string()),
  updated: z.array(
    z.object({ id: z.string(), before: propsSchema, after: propsSchema, version: z.number().int() }),
  ),
  removed: z
    .array(z.object({ props: propsSchema, body: z.string().nullable(), untrusted: z.boolean().optional() }))
    .optional(),
});
type Params = z.infer<typeof params>;

async function tableOf(
  deps: AppDeps,
  row: ActionRow,
  actorUserId: string,
): Promise<{ p: Params; table: TableRow; viewer: BaseViewer; databaseId: string }> {
  const p = params.parse(row.params);
  const viewer: BaseViewer = { workspaceId: row.workspaceId, userId: actorUserId };
  try {
    const table = await readableTableById(deps.db, viewer, p.tableId);
    const databaseId = row.target.id.startsWith("dbs_") ? row.target.id : table.databaseId;
    if (databaseId !== table.databaseId) {
      await tableIn(deps.db, viewer, databaseId, p.tableId);
    }
    return { p, table, viewer, databaseId };
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) throw gone();
    throw err;
  }
}

function asGone(err: unknown): never {
  if (err instanceof HttpError && err.status === 404) throw gone();
  throw err;
}

function replaceWith(table: TableRow, current: Props, target: Props): Record<string, unknown> {
  const writable = new Set(table.defs.map((d) => d.id));
  const out: Record<string, unknown> = {};
  for (const k of new Set([...Object.keys(current), ...Object.keys(target)])) {
    if (!writable.has(k)) {
      if (k in target) throw changed("The database's properties changed");
      continue;
    }
    if (JSON.stringify(current[k]) !== JSON.stringify(target[k])) out[k] = target[k] ?? null;
  }
  return out;
}

async function checkUpdated(tx: Tx, table: TableRow, updated: Params["updated"]) {
  if (!updated.length) return new Map<string, Props>();
  const rows = await tx
    .select({ id: dbRows.id, version: dbRows.version, props: dbRows.props })
    .from(dbRows)
    .where(
      and(
        eq(dbRows.tableId, table.id),
        inArray(
          dbRows.id,
          updated.map((u) => u.id),
        ),
      ),
    )
    .for("update");
  for (const u of updated) {
    const now = rows.find((r) => r.id === u.id);
    if (!now || now.version !== u.version) throw changed("Someone changed a row after the agent");
  }
  return new Map(rows.map((r) => [r.id, r.props]));
}

function asChanged(err: unknown): never {
  if (err instanceof HttpError && err.code === "base.invalid_props")
    throw changed("The database's properties changed after the agent");
  throw err;
}

type Ops = Parameters<Parameters<typeof rewriteRows>[3]>[0];

async function rewrite(ops: Ops, updated: Params["updated"], side: "before" | "after") {
  const current = await checkUpdated(ops.tx, ops.table, updated);
  const out: Params["updated"] = [];
  for (const u of updated) {
    const write = replaceWith(ops.table, current.get(u.id) ?? {}, u[side]);
    const saved = await ops.update(u.id, { props: write, parentVersion: u.version }).catch(asChanged);
    out.push({ ...u, version: saved.version });
  }
  return out;
}

async function setParams(tx: Tx, row: ActionRow, next: Partial<Params>) {
  await tx
    .update(reversibleActions)
    .set({ params: { ...row.params, ...next } })
    .where(eq(reversibleActions.id, row.id));
}

// Single transaction for all rows and action params so partial failures revert nothing.
export const BASE_UNDOERS: Record<"base_rows_upserted", Undoer> = {
  base_rows_upserted: {
    async undo(deps, row, actorUserId) {
      const { p, table, viewer, databaseId } = await tableOf(deps, row, actorUserId);
      await rewriteRows(
        deps,
        table,
        person(actorUserId),
        async (ops) => {
          const made = p.created.length
            ? await ops.tx
                .select()
                .from(dbRows)
                .where(and(eq(dbRows.tableId, table.id), inArray(dbRows.id, p.created)))
                .for("update")
            : [];
          if (made.some((r) => r.version > 1)) throw changed("Someone edited a row the agent created");
          const updated = await rewrite(ops, p.updated, "before");
          await ops.remove(made.map((r) => r.id));
          await setParams(ops.tx, row, {
            updated,
            created: [],
            removed: made.map((r) => ({ props: r.props, body: r.body, untrusted: r.untrusted })),
          });
        },
        viewer,
        databaseId,
      ).catch(asGone);
    },
    async redo(deps, row, actorUserId) {
      const { p, table, viewer, databaseId } = await tableOf(deps, row, actorUserId);
      await rewriteRows(
        deps,
        table,
        person(actorUserId),
        async (ops) => {
          const updated = await rewrite(ops, p.updated, "after");
          const created: string[] = [];
          for (const r of p.removed ?? []) {
            const made = await ops
              .create({
                props: r.props,
                ...(r.body ? { body: r.body } : {}),
                ...(r.untrusted ? { untrusted: true } : {}),
              })
              .catch(asChanged);
            created.push(made.id);
          }
          await setParams(ops.tx, row, { updated, created, removed: [] });
        },
        viewer,
        databaseId,
      ).catch(asGone);
    },
  },
};
