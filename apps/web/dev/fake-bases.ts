// Bases for the fake server: tables with their schema, views and rows, relations and two rollups (count
// and sum, worked out when a row is read), searches by title, and the version checks that give a
// conflict. Changes announce themselves on the workspace's socket. Never part of the production build.
import type * as T from "@vanr/contract";
import { keyBetween } from "@vanr/engine/bases/position";
import { biResultToXlsx } from "../src/areas/files/bases/bi-engine.ts";
import type { FilesHost, FilesReply } from "./fake-files.ts";

type BaseScope = { workspaceId: string; user: T.User; role: T.Role };

export type BasesHost = FilesHost & {
  /** Resolves an active, readable Wiki page by id or slug for `pageSlug` binding. */
  resolveWikiPage?: (
    scope: BaseScope,
    pageIdOrSlug: string,
  ) => { pageId: string; slug: string; title: string } | null;
  /** Whether `scope` may read `base` (defaults to allowed when omitted). */
  canReadBase?: (scope: BaseScope, base: FakeBase) => boolean;
};

type FakeRow = Omit<T.BaseRow, "computed"> & { body: string };
export type FakeBase = {
  workspaceId: string;
  id: string;
  title: string;
  createdBy: T.ActorRef;
  updatedAt: string;
  table: T.BaseTable;
  views: T.BaseView[];
  rows: FakeRow[];
  linked?: boolean;
  pageId?: string | null;
  sourceFileId?: string | null;
};

const reply = (status: number, body: unknown): FilesReply => ({ status, body });
const fail = (status: number, code: string, message: string) => reply(status, { error: { code, message } });
const notFound = () => fail(404, "not_found", "Not found");
const text = (value: unknown) => (typeof value === "string" ? value : undefined);
const record = (value: unknown) =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** The days a date cell covers, or none. */
function daysOf(value: unknown): [from: string, to: string] | undefined {
  const { start, end } = record(value) ?? {};
  if (typeof start !== "string") return undefined;
  return [start.slice(0, 10), typeof end === "string" ? end.slice(0, 10) : start.slice(0, 10)];
}

/** One condition on a row, for the few operators the tests use. */
function matches(condition: { prop: string; op?: string; value?: unknown }, row: FakeRow): boolean {
  const value = row.props[condition.prop];
  const days = daysOf(value);
  const empty =
    value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
  switch (condition.op ?? "eq") {
    case "empty":
      return empty;
    case "not_empty":
      return !empty;
    case "neq":
      return value !== condition.value;
    case "contains":
      return typeof value === "string" && value.toLowerCase().includes(String(condition.value).toLowerCase());
    case "gt":
      return typeof value === "number" && value > Number(condition.value);
    case "lt":
      return typeof value === "number" && value < Number(condition.value);
    case "gte":
      return typeof value === "number" && value >= Number(condition.value);
    case "lte":
      return typeof value === "number" && value <= Number(condition.value);
    case "overlaps": {
      const [from, to] = condition.value as [string, string];
      return days !== undefined && days[0] <= to && days[1] >= from;
    }
    case "on_or_before":
      return days !== undefined && days[0] <= String(condition.value);
    case "on_or_after":
      return days !== undefined && days[0] >= String(condition.value);
    case "has":
      return Array.isArray(value) && value.includes(condition.value);
    default:
      return value === condition.value;
  }
}

/** A filter on a row: a condition, or groups of them joined by "and" or "or", nested as deep as given. */
function matchesFilter(filter: T.BaseFilter | null | undefined, row: FakeRow): boolean {
  if (filter === null || filter === undefined) return true;
  if ("and" in filter) return filter.and.every((each) => matchesFilter(each, row));
  if ("or" in filter) return filter.or.some((each) => matchesFilter(each, row));
  return matches(filter, row);
}

/** A view's saved filter and its quick filters, joined with "and", as the server reads a view. */
function matchesView(config: T.BaseViewConfig, row: FakeRow): boolean {
  return (config.quickFilters ?? []).every((each) => matches(each, row)) && matchesFilter(config.filter, row);
}

export class FakeBases {
  bases: FakeBase[] = [];
  private counter = 0;

  constructor(private readonly host: BasesHost) {}

  private nextId(prefix: string) {
    this.counter += 1;
    return `${prefix}_${this.counter.toString(36).padStart(4, "0")}`;
  }

  /** A base with a title property and one grid view. */
  make(workspaceId: string, title: string, createdBy: T.ActorRef, extra: T.BasePropDef[] = []): FakeBase {
    const id = this.nextId("db");
    const tableId = `${id}_t`;
    const titlePropId = `${id}_title`;
    const base: FakeBase = {
      workspaceId,
      id,
      title,
      createdBy,
      updatedAt: this.host.now().toISOString(),
      table: {
        id: tableId,
        databaseId: id,
        name: title,
        titlePropId,
        schemaVersion: 1,
        defs: [{ id: titlePropId, name: "Name", type: "text" }, ...extra],
        formulaErrors: {},
        recalc: { done: 0, pending: false, version: 0 },
      },
      views: [
        { id: `${id}_v1`, databaseId: id, tableId, name: "Grid", type: "table", position: "a", config: {} },
      ],
      rows: [],
    };
    this.bases.push(base);
    return base;
  }

  /** The key after a row, before one, or at the end, as the server works it out over the whole table. */
  private place(base: FakeBase, at: { id?: string; afterId?: unknown; beforeId?: unknown }): string {
    const keys = base.rows
      .filter((each) => each.id !== at.id)
      .map((each) => each.position)
      .sort((a, b) => (a < b ? -1 : 1));
    const of = (id: unknown) => base.rows.find((each) => each.id === id)?.position;
    const [after, before] = [of(at.afterId), of(at.beforeId)];
    if (after !== undefined) return keyBetween(after, keys.find((key) => key > after) ?? null);
    if (before !== undefined) return keyBetween(keys.findLast((key) => key < before) ?? null, before);
    return keyBetween(keys.at(-1) ?? null, null);
  }

  row(base: FakeBase, props: Record<string, unknown>, by: T.ActorRef): FakeRow {
    const now = this.host.now().toISOString();
    const row: FakeRow = {
      id: this.nextId("dbr"),
      databaseId: base.id,
      tableId: base.table.id,
      position: this.place(base, {}),
      props,
      createdAt: now,
      createdBy: by,
      editedAt: now,
      editedBy: by,
      hasBody: false,
      version: 1,
      body: "",
    };
    base.rows.push(row);
    return row;
  }

  /** Tasks (a status and hours) and Projects, whose Tasks relation sums their hours. */
  seed(): void {
    this.bases = [];
    const ana: T.ActorRef = { type: "person", id: "usr_ana" };
    const status: T.BasePropDef = {
      id: "status",
      name: "Status",
      type: "status",
      options: [
        { id: "todo", name: "To do" },
        { id: "doing", name: "Doing" },
        { id: "done", name: "Done" },
      ],
      groups: { todo: ["todo"], inProgress: ["doing"], done: ["done"] },
    };
    const tasks = this.make("workspace_birchwood", "Tasks", ana, [
      status,
      { id: "hours", name: "Hours", type: "number" },
    ]);
    const wash = this.row(tasks, { [tasks.table.titlePropId]: "Wash", status: "todo", hours: 2 }, ana);
    const dry = this.row(tasks, { [tasks.table.titlePropId]: "Dry", status: "done", hours: 3 }, ana);
    const projects = this.make("workspace_birchwood", "Projects", ana, [
      { id: "tasks", name: "Tasks", type: "relation", relation: { tableId: tasks.table.id } },
      {
        id: "total",
        name: "Total hours",
        type: "rollup",
        rollup: { relationPropId: "tasks", targetPropId: "hours", fn: "sum", resultType: "number" },
      },
    ]);
    this.row(projects, { [projects.table.titlePropId]: "Home", tasks: [wash.id, dry.id] }, ana);
  }

  private find(workspaceId: string, id: unknown) {
    return this.bases.find((base) => base.workspaceId === workspaceId && base.id === id);
  }

  private rowById(id: string) {
    for (const base of this.bases) {
      const row = base.rows.find((each) => each.id === id);
      if (row !== undefined) return { base, row };
    }
    return undefined;
  }

  private computed(base: FakeBase, row: FakeRow): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const def of base.table.defs) {
      if (def.type !== "rollup" || def.rollup === undefined) continue;
      const ids = row.props[def.rollup.relationPropId];
      const linked = (Array.isArray(ids) ? ids : []).flatMap((id) => {
        const found = this.rowById(String(id));
        return found === undefined ? [] : [found.row];
      });
      const target = def.rollup.targetPropId;
      out[def.id] =
        def.rollup.fn === "count"
          ? linked.length
          : def.rollup.fn === "sum"
            ? linked.reduce(
                (sum, each) =>
                  sum + (typeof each.props[target] === "number" ? (each.props[target] as number) : 0),
                0,
              )
            : null;
    }
    return out;
  }

  private shown(base: FakeBase, row: FakeRow): T.BaseRow {
    const { body: _body, ...rest } = row;
    return { ...rest, computed: this.computed(base, row) };
  }

  private linked(rows: FakeRow[], base: FakeBase): Record<string, T.BaseLinkedRow> {
    const out: Record<string, T.BaseLinkedRow> = {};
    for (const def of base.table.defs.filter((each) => each.type === "relation")) {
      for (const row of rows) {
        const ids = row.props[def.id];
        for (const id of Array.isArray(ids) ? ids : []) {
          const found = this.rowById(String(id));
          if (found === undefined) continue;
          const title = found.row.props[found.base.table.titlePropId];
          out[String(id)] = {
            databaseId: found.base.id,
            tableId: found.base.table.id,
            title: typeof title === "string" ? title : "",
          };
        }
      }
    }
    return out;
  }

  /** Whether `base` owns its own table (false for linked views created over another base's table). */
  ownsTable(base: FakeBase): boolean {
    return base.table.databaseId === base.id;
  }

  /** Table ids currently exposed by `base`: its own table (if owned) plus every table referenced by its views. */
  exposedTableIds(base: FakeBase): string[] {
    const ids = new Set<string>();
    for (const view of base.views) ids.add(view.tableId);
    if (this.ownsTable(base)) ids.add(base.table.id);
    return [...ids];
  }

  ownerBaseForTable(workspaceId: string, tableId: string): FakeBase | undefined {
    return this.bases.find(
      (each) => each.workspaceId === workspaceId && this.ownsTable(each) && each.table.id === tableId,
    );
  }

  private targetBaseForTable(
    scope: BaseScope | undefined,
    base: FakeBase,
    tableId?: string,
  ): FakeBase | undefined {
    const exposed = this.exposedTableIds(base);
    const chosen = tableId !== undefined ? (exposed.includes(tableId) ? tableId : undefined) : exposed[0];
    if (!chosen) return undefined;
    const owner = this.ownerBaseForTable(base.workspaceId, chosen);
    if (!owner) return undefined;
    if (scope && this.host.canReadBase && !this.host.canReadBase(scope, owner)) return undefined;
    return owner;
  }

  private targetRowInBase(
    scope: BaseScope | undefined,
    base: FakeBase,
    rowId: unknown,
  ): { owner: FakeBase; row: FakeRow } | undefined {
    if (typeof rowId !== "string") return undefined;
    const exposed = new Set(this.exposedTableIds(base));
    for (const candidate of this.bases) {
      if (candidate.workspaceId !== base.workspaceId || !this.ownsTable(candidate)) continue;
      if (!exposed.has(candidate.table.id)) continue;
      const row = candidate.rows.find((each) => each.id === rowId);
      if (!row) continue;
      if (scope && this.host.canReadBase && !this.host.canReadBase(scope, candidate)) return undefined;
      return { owner: candidate, row };
    }
    return undefined;
  }

  private summary(base: FakeBase): T.BaseSummary {
    return {
      id: base.id,
      createdBy: base.createdBy,
      icon: null,
      kind: base.linked ? "linked" : "database",
      page: null,
      rowCount: base.linked ? 0 : base.rows.length,
      tableId: base.linked ? null : base.table.id,
      title: base.title,
      updatedAt: base.updatedAt,
    };
  }

  private detail(base: FakeBase, scope?: BaseScope): T.Base {
    const tables: T.BaseTable[] = [];
    for (const tableId of this.exposedTableIds(base)) {
      const owner = this.ownerBaseForTable(base.workspaceId, tableId);
      if (!owner) continue;
      if (scope && this.host.canReadBase && !this.host.canReadBase(scope, owner)) continue;
      tables.push(owner.table);
    }
    const seenRelations = new Set<string>();
    const relationTargets = tables.flatMap((table) =>
      table.defs.flatMap((def) => {
        const relTableId = def.relation?.tableId;
        if (!relTableId || seenRelations.has(relTableId)) return [];
        const target = this.ownerBaseForTable(base.workspaceId, relTableId);
        if (!target) return [];
        seenRelations.add(relTableId);
        return [
          {
            databaseId: target.id,
            databaseTitle: target.title,
            tableId: target.table.id,
            titlePropId: target.table.titlePropId,
          },
        ];
      }),
    );
    return {
      ...this.summary(base),
      deletable: true,
      relationTargets,
      tables,
      views: base.views,
    };
  }

  /** A row's cells as the server reads them: its props, what is worked out, and when and by whom it was made. */
  private cells(base: FakeBase, row: FakeRow): Record<string, unknown> {
    const system: Partial<Record<T.BasePropType, unknown>> = {
      created_time: { start: row.createdAt },
      edited_time: { start: row.editedAt },
      creator: [row.createdBy],
      editor: [row.editedBy],
    };
    const own = base.table.defs.flatMap((def) => (def.type in system ? [[def.id, system[def.type]]] : []));
    return { ...row.props, ...this.computed(base, row), ...Object.fromEntries(own) };
  }

  private grouped(base: FakeBase, rows: FakeRow[], prop: string): Map<string | null, FakeRow[]> {
    const groups = new Map<string | null, FakeRow[]>();
    const checkbox = base.table.defs.some((def) => def.id === prop && def.type === "checkbox");
    for (const row of rows) {
      const cell = this.cells(base, row)[prop];
      const value = Array.isArray(cell) ? cell.map((each: T.ActorRef) => `${each.type}:${each.id}`)[0] : cell;
      const none = value === undefined || value === null || value === "";
      const key = checkbox ? String(value === true) : none ? null : (daysOf(value)?.[0] ?? String(value));
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    return groups;
  }

  /** The rows a query or a chart keeps. */
  private kept(base: FakeBase, params: Record<string, unknown>, views: T.BaseView[] = base.views): FakeRow[] {
    const search = text(params.search)?.toLowerCase();
    const view = views.find((each) => each.id === params.viewId);
    const ordered = base.rows.toSorted((a, b) => (a.position < b.position ? -1 : 1));
    return ordered.filter((stored) => {
      const row = { ...stored, props: this.cells(base, stored) };
      const title = row.props[base.table.titlePropId];
      const found =
        search === undefined || (typeof title === "string" && title.toLowerCase().includes(search));
      // The filter sent with the query wins over the view's, as on the server.
      const filtered =
        params.filter !== undefined
          ? matchesFilter(params.filter as T.BaseFilter | null, row)
          : view === undefined || matchesView(view.config, row);
      return found && filtered && matchesFilter(params.within as T.BaseFilter | null | undefined, row);
    });
  }

  private touched(base: FakeBase, type = "base.updated") {
    base.updatedAt = this.host.now().toISOString();
    this.host.emit(base.workspaceId, { type, baseId: base.id });
  }

  operations(): Record<
    string,
    (params: Record<string, unknown>, session: string | undefined, raw?: unknown) => FilesReply
  > {
    const within =
      (handler: (scope: BaseScope, params: Record<string, unknown>, raw?: unknown) => FilesReply) =>
      (params: Record<string, unknown>, session: string | undefined, raw?: unknown) => {
        const scope = this.host.scope(params, session);
        return "status" in scope ? scope : handler(scope, params, raw);
      };
    const inBase = (
      handler: (
        base: FakeBase,
        params: Record<string, unknown>,
        user: T.User,
        raw?: unknown,
        scope?: BaseScope,
      ) => FilesReply,
    ) =>
      within((scope, params, raw) => {
        const base = this.find(scope.workspaceId, params.baseId);
        if (base === undefined) return notFound();
        if (this.host.canReadBase && !this.host.canReadBase(scope, base)) return notFound();
        return handler(base, params, scope.user, raw, scope);
      });
    const inTableBase = (
      handler: (
        target: FakeBase,
        requested: FakeBase,
        params: Record<string, unknown>,
        user: T.User,
        raw?: unknown,
      ) => FilesReply,
    ) =>
      inBase((base, params, user, raw, scope) => {
        const target = this.targetBaseForTable(scope, base, text(params.tableId));
        return target === undefined ? notFound() : handler(target, base, params, user, raw);
      });
    const inRowBase = (
      handler: (
        owner: FakeBase,
        row: FakeRow,
        requested: FakeBase,
        params: Record<string, unknown>,
        user: T.User,
        raw?: unknown,
      ) => FilesReply,
    ) =>
      inBase((base, params, user, raw, scope) => {
        const found = this.targetRowInBase(scope, base, params.rowId);
        return found === undefined ? notFound() : handler(found.owner, found.row, base, params, user, raw);
      });
    const me = (user: T.User): T.ActorRef => ({ type: "person", id: user.id });
    return {
      listBases: within((scope) =>
        reply(200, {
          bases: this.bases
            .filter(
              (base) =>
                base.workspaceId === scope.workspaceId &&
                (!this.host.canReadBase || this.host.canReadBase(scope, base)),
            )
            .map((base) => this.summary(base)),
        }),
      ),
      getBase: inBase((base, _params, _user, _raw, scope) => reply(200, this.detail(base, scope))),
      createBase: within((scope, params) => {
        const title = text(params.title)?.trim();
        if (title === undefined || title === "") return fail(400, "invalid_request", "Invalid body");
        const pageSlug = text(params.pageSlug)?.trim();
        let pageId: string | null = null;
        if (pageSlug) {
          if (this.host.resolveWikiPage) {
            const page = this.host.resolveWikiPage(scope, pageSlug);
            if (!page) return fail(404, "not_found", "Page not found");
            pageId = page.pageId;
          } else {
            pageId = pageSlug;
          }
        }
        const linkedTableId = text(params.linkedTableId)?.trim();
        if (linkedTableId) {
          const source = this.ownerBaseForTable(scope.workspaceId, linkedTableId);
          if (!source || (this.host.canReadBase && !this.host.canReadBase(scope, source))) {
            return fail(404, "not_found", "Table not found");
          }
          const id = this.nextId("db");
          const linkedBase: FakeBase = {
            workspaceId: scope.workspaceId,
            id,
            title,
            createdBy: { type: "person", id: scope.user.id },
            updatedAt: this.host.now().toISOString(),
            table: source.table,
            views: [
              {
                id: `${id}_v1`,
                databaseId: id,
                tableId: source.table.id,
                name: "Grid",
                type: "table",
                position: "a",
                config: {},
              },
            ],
            rows: [],
            linked: true,
            ...(pageId ? { pageId } : {}),
          };
          this.bases.push(linkedBase);
          this.host.emit(scope.workspaceId, { type: "base.created", baseId: linkedBase.id });
          return reply(201, this.detail(linkedBase, scope));
        }
        const base = this.make(scope.workspaceId, title, { type: "person", id: scope.user.id });
        if (pageId) base.pageId = pageId;
        this.host.emit(scope.workspaceId, { type: "base.created", baseId: base.id });
        return reply(201, this.detail(base, scope));
      }),
      updateBase: inBase((base, params, _user, _raw, scope) => {
        const title = text(params.title)?.trim();
        if (title !== undefined && title !== "") base.title = title;
        this.touched(base);
        return reply(200, this.detail(base, scope));
      }),
      deleteBase: inBase((base) => {
        const deletedTableId = this.ownsTable(base) ? base.table.id : null;
        this.bases = this.bases.filter((each) => each !== base);
        const goneIds: string[] = [];
        const touchedBases: FakeBase[] = [];
        if (deletedTableId !== null) {
          for (const other of this.bases) {
            if (other.workspaceId !== base.workspaceId) continue;
            const before = other.views.length;
            other.views = other.views.filter((v) => v.tableId !== deletedTableId);
            if (other.views.length === before) continue;
            if (other.views.length === 0) {
              if (other.linked && !this.ownsTable(other)) {
                goneIds.push(other.id);
              } else if (this.ownsTable(other)) {
                other.views.push({
                  id: this.nextId("dbv"),
                  databaseId: other.id,
                  tableId: other.table.id,
                  name: "",
                  type: "table",
                  position: keyBetween(null, null),
                  config: {},
                });
                touchedBases.push(other);
              }
            } else {
              touchedBases.push(other);
            }
          }
          if (goneIds.length > 0) {
            const goneSet = new Set(goneIds);
            this.bases = this.bases.filter((each) => !goneSet.has(each.id));
          }
        }
        for (const updated of touchedBases) this.touched(updated);
        for (const id of [base.id, ...goneIds]) {
          this.host.emit(base.workspaceId, { type: "base.deleted", baseId: id });
        }
        return reply(204, null);
      }),
      setBaseTableSchema: inTableBase((base, _requested, params) => {
        if (params.parentVersion !== base.table.schemaVersion)
          return fail(409, "base.schema_conflict", "Changed first");
        const defs = Array.isArray(params.defs) ? (params.defs as T.BasePropDef[]) : [];
        if (defs.find((def) => def.id === base.table.titlePropId)?.type !== "text") {
          return fail(400, "base.title_required", "The title stays text");
        }
        base.table = {
          ...base.table,
          defs: defs.map((def) =>
            def.type === "rollup" && def.rollup !== undefined
              ? { ...def, rollup: { ...def.rollup, resultType: "number" } }
              : def,
          ),
          schemaVersion: base.table.schemaVersion + 1,
        };
        this.touched(base);
        return reply(200, base.table);
      }),
      createBaseTableQuery: inTableBase((base, requested, params) => {
        const rows = this.kept(base, params, requested.views);
        const by = (params.groupBy as { prop: string } | null | undefined)?.prop;
        const groups = by === undefined ? undefined : [...this.grouped(base, rows, by)];
        const from = Number(params.cursor ?? 0);
        const to = from + (typeof params.limit === "number" ? params.limit : 200);
        // A grouped answer is one page, with the first rows of each group, and no more than 2,000 in all.
        const page = groups?.flatMap(([, each]) => each.slice(0, 100)).slice(0, 2000) ?? rows.slice(from, to);
        return reply(200, {
          rows: page.map((row) => this.shown(base, row)),
          total: rows.length,
          nextCursor: groups === undefined && rows.length > to ? String(to) : null,
          ...(groups && { groups: groups.map(([key, each]) => ({ key, count: each.length })) }),
          linked: this.linked(page, base),
        });
      }),
      createBaseTableAggregate: inTableBase((base, requested, params) => {
        const rows = this.kept(base, params, requested.views);
        const numbers = (each: FakeRow[]) =>
          each.flatMap((row) => {
            const value = this.cells(base, row)[String(params.y)];
            return typeof value === "number" ? [value] : [];
          });
        const total = (each: FakeRow[]): number | null => {
          const values = numbers(each);
          const sum = values.reduce((a, b) => a + b, 0);
          if (params.agg === "sum") return sum;
          if (params.agg === "count" || params.agg === undefined) return each.length;
          if (values.length === 0) return null;
          if (params.agg === "avg") return sum / values.length;
          return params.agg === "min" ? Math.min(...values) : Math.max(...values);
        };
        const groups =
          typeof params.x === "string" ? this.grouped(base, rows, params.x) : new Map([[null, rows]]);
        return reply(200, {
          groups: [...groups].map(([key, each]) => {
            const value = total(each);
            return { key, value: value === null || Number.isFinite(value) ? value : { err: "not_finite" } };
          }),
          total: rows.length,
        });
      }),
      createBaseTableRow: inTableBase((base, _requested, params, user) => {
        const row = this.row(base, record(params.props) ?? {}, me(user));
        this.touched(base, "base.rows");
        return reply(201, this.shown(base, row));
      }),
      getBaseRow: inRowBase((base, row) =>
        reply(200, { ...this.shown(base, row), body: row.body, linked: this.linked([row], base) }),
      ),
      updateBaseRow: inRowBase((base, row, _requested, params, user) => {
        if (params.parentVersion !== undefined && params.parentVersion !== row.version) {
          return fail(409, "base.row_conflict", "Changed first");
        }
        const neighbor = params.afterId ?? params.beforeId;
        if (neighbor !== undefined && !base.rows.some((each) => each.id === neighbor)) {
          return fail(400, "base.bad_position", "Neighbor row not found");
        }
        if (neighbor !== undefined) row.position = this.place(base, { ...params, id: row.id });
        row.props = { ...row.props, ...(record(params.props) ?? {}) };
        if (typeof params.body === "string") {
          row.body = params.body;
          row.hasBody = params.body !== "";
        }
        row.version += 1;
        row.editedAt = this.host.now().toISOString();
        row.editedBy = me(user);
        this.host.emit(base.workspaceId, { type: "base.rows", baseId: base.id, tableId: base.table.id });
        return reply(200, this.shown(base, row));
      }),
      deleteBaseRow: inRowBase((base, row) => {
        base.rows = base.rows.filter((each) => each.id !== row.id);
        this.touched(base, "base.rows");
        return reply(204, null);
      }),
      createBaseView: inBase((base, params, _user, _raw, scope) => {
        const requestedTableId = text(params.tableId)?.trim();
        const fallbackTableId = this.exposedTableIds(base)[0] ?? base.table.id;
        const targetTableId = requestedTableId || fallbackTableId;
        const owner = this.ownerBaseForTable(base.workspaceId, targetTableId);
        if (!owner || (scope && this.host.canReadBase && !this.host.canReadBase(scope, owner))) {
          return notFound();
        }
        const view: T.BaseView = {
          id: this.nextId("dbv"),
          databaseId: base.id,
          tableId: owner.table.id,
          name: text(params.name) ?? "View",
          type: (text(params.type) ?? "table") as T.BaseViewType,
          position: String(base.views.length),
          config: (record(params.config) ?? {}) as T.BaseViewConfig,
        };
        base.views.push(view);
        this.touched(base);
        return reply(201, view);
      }),
      updateBaseView: inBase((base, params) => {
        const view = base.views.find((each) => each.id === params.viewId);
        if (view === undefined) return notFound();
        if (params.config !== undefined) view.config = params.config as T.BaseViewConfig;
        if (typeof params.name === "string") view.name = params.name;
        this.touched(base);
        return reply(200, view);
      }),
      deleteBaseView: inBase((base, params) => {
        if (!base.views.some((each) => each.id === params.viewId)) return notFound();
        if (base.views.length <= 1) return fail(409, "base.last_view", "Keep one view");
        base.views = base.views.filter((each) => each.id !== params.viewId);
        this.touched(base);
        return reply(204, null);
      }),
      exportBaseTable: inTableBase((base, requested) =>
        reply(200, {
          fileName: `${requested.title}.csv`,
          csv: ["Name", ...base.rows.map((row) => String(row.props[base.table.titlePropId] ?? ""))].join(
            "\n",
          ),
        }),
      ),
      exportBaseTableXlsx: inTableBase((base, requested) => {
        const rows = base.rows.map((row) => ({
          name: String(row.props[base.table.titlePropId] ?? ""),
        }));
        return {
          status: 200,
          body: null,
          bytes: {
            data: biResultToXlsx(
              {
                columns: [{ key: "name", label: "Name", source: "primary", type: "text" }],
                rows,
                totalResultRows: rows.length,
                partialSources: [],
                truncated: false,
                joinTruncated: false,
              },
              requested.title,
            ),
            type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          },
        };
      }),
      importBaseTable: inTableBase((base, _requested, params, user) => {
        const csv = text(params.csv)?.trim() ?? "";
        if (csv === "") return fail(400, "base.csv_empty", "Can't read this CSV");
        const lines = csv.split(/\r?\n/).filter((line) => line.trim() !== "");
        const dataLines = lines.slice(1);
        for (const line of dataLines) {
          const title = (line.split(",")[0] ?? "").trim() || "Imported row";
          this.row(base, { [base.table.titlePropId]: title }, me(user));
        }
        this.touched(base, "base.rows");
        return reply(200, { created: dataLines.length, skipped: 0, addedProps: [], table: base.table });
      }),
      importBaseXlsx: within((scope, params, raw) => {
        const title = text(params.title)?.trim();
        if (title === undefined || title === "") return fail(400, "invalid_request", "Invalid title");
        const size = raw instanceof Blob ? raw.size : raw instanceof Uint8Array ? raw.byteLength : 0;
        if (size === 0) return fail(400, "base.xlsx_empty", "This spreadsheet is empty");
        const base = this.make(scope.workspaceId, title, me(scope.user));
        this.row(base, { [base.table.titlePropId]: "Imported row" }, me(scope.user));
        this.host.emit(scope.workspaceId, { type: "base.created", baseId: base.id });
        return reply(201, this.detail(base));
      }),
      importBaseTableXlsx: inTableBase((base, _requested, _params, user, raw) => {
        const size = raw instanceof Blob ? raw.size : raw instanceof Uint8Array ? raw.byteLength : 0;
        if (size === 0) return fail(400, "base.xlsx_empty", "This spreadsheet is empty");
        this.row(base, { [base.table.titlePropId]: "Imported row" }, me(user));
        this.touched(base, "base.rows");
        return reply(200, { created: 1, skipped: 0, addedProps: [], table: base.table });
      }),
    };
  }
}
