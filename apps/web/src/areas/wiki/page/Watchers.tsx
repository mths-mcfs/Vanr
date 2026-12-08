// The premises of a page watched against a Base: a number read from its rows (counted, or summed, averaged, the
// least or the most of a number column, optionally over the rows one condition keeps) and the condition it keeps
// while the page holds ("fewer than 15 open orders"). The server checks them as the rows change; "Check now"
// reads the number at once and says whether the premise holds or is challenged. Who made a watcher, an admin or
// the lead of the watcher's own sector (a global page may watch a sector's Base) changes, pauses or deletes it.
// Editing sends only what changed: a filter the form can't show stays exactly as saved, and a new condition
// (which the server checks at once) is never sent by a rename.
import type { KnowledgeWatcherCheck, WikiWatcherAssertion, WikiWatcherQuery } from "@vanr/client";
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type {
  BaseChartAgg,
  BaseFilter,
  BaseFilterCondition,
  BasePropDef,
  KnowledgeWatcher,
  Role,
  WikiPage,
} from "@vanr/contract";
import {
  Button,
  Callout,
  Chip,
  ConfirmDialog,
  Dialog,
  DialogContent,
  Field,
  Icon,
  Input,
  Select,
  SelectItem,
} from "@vanr/ui";
import { Eye, Pause, Pencil, Play, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useRelativeTime } from "../../../i18n/relative-time.tsx";
import { useGoverns } from "./Governance.tsx";

export const AGGS = ["count", "sum", "avg", "min", "max"] as const satisfies readonly BaseChartAgg[];
export const ASSERT_OPS = ["lt", "lte", "gt", "gte", "eq", "neq"] as const;
type AssertOp = (typeof ASSERT_OPS)[number];
/** The conditions the form writes, by the column's kind; any other filter is kept as it was saved. */
const FILTER_OPS = {
  text: ["eq", "neq", "contains", "empty", "not_empty"],
  number: ["eq", "neq", "gt", "gte", "lt", "lte", "empty", "not_empty"],
} as const;
type FilterKind = keyof typeof FILTER_OPS;
type FilterOp = (typeof FILTER_OPS)[FilterKind][number];
const KNOWN_OPS: readonly FilterOp[] = [...new Set([...FILTER_OPS.text, ...FILTER_OPS.number])];
/** Ops that compare with nothing. */
const UNARY: readonly string[] = ["empty", "not_empty"];
const NAME_MAX = 200;
/** The selects' "nothing picked" value: never a column id. */
const NONE = "none";

const kindOf = (def: BasePropDef): FilterKind | undefined =>
  def.type === "number" ? "number" : def.type === "text" ? "text" : undefined;

/** The watcher's query as the form reads it: what the server keeps is an open record. */
function queryOf(watcher: KnowledgeWatcher): WikiWatcherQuery {
  const q = watcher.query;
  const agg = AGGS.find((each) => each === q.agg) ?? "count";
  return {
    agg,
    ...(typeof q.tableId === "string" && { tableId: q.tableId }),
    ...(typeof q.prop === "string" && { prop: q.prop }),
    ...(typeof q.filter === "object" && q.filter !== null && { filter: q.filter as BaseFilter }),
  };
}

function assertionOf(watcher: KnowledgeWatcher): WikiWatcherAssertion {
  const a = watcher.assertion;
  return {
    op: ASSERT_OPS.find((each) => each === a.op) ?? "lt",
    value: typeof a.value === "number" ? a.value : 0,
  };
}

/** Equal whatever the order of their keys. */
const sameJson = (a: unknown, b: unknown) => canonical(a) === canonical(b);
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null)
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

/** A query as the form sends it: the column only for a number other than the count, the filter always. */
const queryFor = (q: WikiWatcherQuery): WikiWatcherQuery => ({
  agg: q.agg,
  ...(q.tableId !== undefined && { tableId: q.tableId }),
  ...(q.agg !== "count" && q.prop !== undefined && { prop: q.prop }),
  filter: q.filter ?? null,
});

/** A filter the form can show and change: one condition on a column. */
const simpleCondition = (filter: BaseFilter | null | undefined): BaseFilterCondition | undefined =>
  filter != null && "prop" in filter ? filter : undefined;

/** A number as typed, with a comma or a dot for decimals. */
function readNumber(text: string): number | undefined {
  const clean = text.trim().replace(",", ".");
  if (clean === "" || !/^-?\d+(\.\d+)?$/.test(clean)) return undefined;
  const value = Number(clean);
  return Number.isFinite(value) ? value : undefined;
}

export function Watchers({
  workspaceId,
  page,
  role,
  userId,
  editable,
}: {
  workspaceId: string;
  page: WikiPage;
  role: Role;
  userId: string | undefined;
  /** This person may write the page: they may add a watcher to it. */
  editable: boolean;
}) {
  const t = useMessages("wiki");
  const common = useMessages("common");
  const watchers = useApiQuery("listWikiWatchers", { workspaceId, query: { pageId: page.slug } });
  const [editing, setEditing] = useState<KnowledgeWatcher | "new" | null>(null);
  const list = watchers.data ?? [];
  return (
    <section className="wiki-side__section wiki-watchers" aria-labelledby="wiki-watchers">
      <div className="wiki-watchers__head">
        <h2 id="wiki-watchers" className="wiki-side__heading">
          {t("watchers.title")}
        </h2>
        {editable && (
          <Button size="sm" variant="ghost" icon={<Icon icon={Plus} />} onClick={() => setEditing("new")}>
            {t("watchers.add")}
          </Button>
        )}
      </div>
      {watchers.isError && watchers.data === undefined ? (
        // A side section that fails to load says so in place, without interrupting the page it sits beside.
        <Callout
          tone="danger"
          title={t("watchers.failed")}
          actions={
            <Button size="sm" aria-label={t("watchers.retry")} onClick={() => void watchers.refetch()}>
              {common("action.retry")}
            </Button>
          }
        />
      ) : watchers.isPending ? null : list.length === 0 ? (
        <p className="wiki-side__empty">{t("watchers.none")}</p>
      ) : (
        <ul className="wiki-watchers__list">
          {list.map((watcher) => (
            <WatcherItem
              key={watcher.id}
              workspaceId={workspaceId}
              watcher={watcher}
              role={role}
              userId={userId}
              onEdit={() => setEditing(watcher)}
            />
          ))}
        </ul>
      )}
      {editing !== null && (
        <WatcherDialog
          workspaceId={workspaceId}
          page={page}
          {...(editing !== "new" && { watcher: editing })}
          onClose={() => setEditing(null)}
        />
      )}
    </section>
  );
}

/** What a watcher reads and keeps, in words: "Sum of Amount in Orders stays under 15". */
function useRuleText(workspaceId: string, watcher: KnowledgeWatcher) {
  const t = useMessages("wiki");
  const { locale } = useLocale();
  const query = queryOf(watcher);
  const assertion = assertionOf(watcher);
  const bases = useApiQuery("listBases", { workspaceId });
  const base = useApiQuery(
    "getBase",
    { workspaceId, baseId: watcher.databaseId },
    { enabled: query.agg !== "count" || query.filter != null, retry: false },
  );
  const title = bases.data?.find((each) => each.id === watcher.databaseId)?.title ?? t("watchers.baseHidden");
  const columns = base.data?.tables.flatMap((table) => table.defs) ?? [];
  const column = (id: string | undefined) => columns.find((def) => def.id === id)?.name ?? id ?? "";
  const measure =
    query.agg === "count"
      ? t("watchers.measure.count", { base: title })
      : t("watchers.measure.agg", {
          agg: t(`watchers.agg.${query.agg}`),
          prop: column(query.prop),
          base: title,
        });
  const condition = simpleCondition(query.filter);
  return {
    measure,
    rule: t(`watchers.rule.${assertion.op}`, {
      measure,
      value: new Intl.NumberFormat(locale).format(assertion.value),
    }),
    filter:
      query.filter == null
        ? undefined
        : condition === undefined
          ? t("watchers.filterSaved")
          : t("watchers.filterText", {
              prop: column(condition.prop),
              op: (() => {
                const known = KNOWN_OPS.find((each) => each === condition.op);
                return known === undefined ? condition.op : t(`watchers.filterOp.${known}`);
              })(),
              value: UNARY.includes(condition.op) ? "" : String(condition.value ?? ""),
            }).trim(),
  };
}

function WatcherItem({
  workspaceId,
  watcher,
  role,
  userId,
  onEdit,
}: {
  workspaceId: string;
  watcher: KnowledgeWatcher;
  role: Role;
  userId: string | undefined;
  onEdit: () => void;
}) {
  // Who made it, or who governs the watcher's own sector (the server's rule), whatever the page's sector is.
  const governs = useGoverns(workspaceId, watcher.sectorId, role, userId);
  const manages = governs || (watcher.createdBy.type === "person" && watcher.createdBy.id === userId);
  const t = useMessages("wiki");
  const common = useMessages("common");
  const { locale } = useLocale();
  const when = useRelativeTime();
  const describe = useErrorMessage("wiki");
  const text = useRuleText(workspaceId, watcher);
  const [result, setResult] = useState<KnowledgeWatcherCheck | null>(null);
  const [deleting, setDeleting] = useState(false);
  const refresh = () => [{ method: "listWikiWatchers" as const, args: { workspaceId } }];
  const check = useApiMutation("checkWikiWatcher", { invalidates: refresh, onSuccess: setResult });
  const update = useApiMutation("updateWikiWatcher", { invalidates: refresh });
  const remove = useApiMutation("deleteWikiWatcher", { invalidates: refresh });
  const failure = [check, update, remove].find((each) => each.isError)?.error;
  const number = new Intl.NumberFormat(locale);
  const verdict =
    result === null
      ? null
      : result.skipped !== null
        ? { tone: "neutral", text: t(`watchers.skipped.${result.skipped}`) }
        : result.holds === null
          ? { tone: "neutral", text: t("watchers.noValue") }
          : {
              tone: result.holds ? "success" : "danger",
              text: t(result.holds ? "watchers.holding" : "watchers.challenged", {
                value: result.value === null ? "" : number.format(result.value),
              }),
            };

  return (
    <li className="wiki-watcher" aria-label={watcher.name} data-status={watcher.status}>
      <div className="wiki-watcher__head">
        <Icon icon={Eye} />
        <span className="wiki-watcher__name">{watcher.name}</span>
        {watcher.status !== "active" && <Chip>{t(`watchers.status.${watcher.status}`)}</Chip>}
      </div>
      <p className="wiki-watcher__rule">{text.rule}</p>
      {text.filter !== undefined && <p className="wiki-watcher__meta">{text.filter}</p>}
      <p className="wiki-watcher__meta">
        {watcher.lastCheckedAt === null
          ? t("watchers.neverChecked")
          : t("watchers.lastChecked", { when: when(watcher.lastCheckedAt) })}
        {watcher.fireCount > 0 && ` · ${t("watchers.fired", { count: watcher.fireCount })}`}
      </p>
      {verdict !== null && (
        <p className="wiki-watcher__verdict" role="status" data-tone={verdict.tone}>
          {verdict.text}
        </p>
      )}
      <div className="wiki-watcher__actions">
        <Button
          size="sm"
          variant="ghost"
          icon={<Icon icon={RefreshCw} />}
          loading={check.isPending}
          aria-label={t("watchers.checkOne", { name: watcher.name })}
          onClick={() => check.mutate({ workspaceId, watcherId: watcher.id })}
        >
          {t("watchers.check")}
        </Button>
        {manages && (
          <>
            <Button
              size="sm"
              variant="ghost"
              icon={<Icon icon={Pencil} />}
              aria-label={t("watchers.editOne", { name: watcher.name })}
              onClick={onEdit}
            />
            {watcher.status !== "archived" && (
              <Button
                size="sm"
                variant="ghost"
                icon={<Icon icon={watcher.status === "paused" ? Play : Pause} />}
                loading={update.isPending}
                aria-label={t(watcher.status === "paused" ? "watchers.resumeOne" : "watchers.pauseOne", {
                  name: watcher.name,
                })}
                onClick={() =>
                  update.mutate({
                    workspaceId,
                    watcherId: watcher.id,
                    body: { status: watcher.status === "paused" ? "active" : "paused" },
                  })
                }
              />
            )}
            <Button
              size="sm"
              variant="ghost"
              icon={<Icon icon={Trash2} />}
              aria-label={t("watchers.deleteOne", { name: watcher.name })}
              onClick={() => setDeleting(true)}
            />
          </>
        )}
      </div>
      {failure != null && (
        <Callout tone="danger" role="alert">
          {describe(failure)}
        </Callout>
      )}
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        tone="danger"
        title={t("watchers.deleteTitle", { name: watcher.name })}
        description={t("watchers.deleteBody")}
        confirmLabel={t("watchers.delete")}
        cancelLabel={common("action.cancel")}
        confirming={remove.isPending}
        onConfirm={() =>
          remove.mutate(
            { workspaceId, watcherId: watcher.id },
            { onSuccess: () => setDeleting(false), onError: () => setDeleting(false) },
          )
        }
      />
    </li>
  );
}

function WatcherDialog({
  workspaceId,
  page,
  watcher,
  onClose,
}: {
  workspaceId: string;
  page: WikiPage;
  /** The watcher to change; without it, a new one on this page. */
  watcher?: KnowledgeWatcher;
  onClose: () => void;
}) {
  const t = useMessages("wiki");
  const common = useMessages("common");
  const describe = useErrorMessage("wiki");
  const start = watcher === undefined ? undefined : queryOf(watcher);
  const startAssertion = watcher === undefined ? undefined : assertionOf(watcher);
  const startCondition = simpleCondition(start?.filter);
  const savedFilter = start?.filter ?? null;
  const [name, setName] = useState(watcher?.name ?? "");
  const [baseId, setBaseId] = useState(watcher?.databaseId ?? "");
  const [agg, setAgg] = useState<BaseChartAgg>(start?.agg ?? "count");
  const [prop, setProp] = useState(start?.prop ?? "");
  // The saved filter goes back exactly as it is until the person changes the rows here.
  const [filterTouched, setFilterTouched] = useState(false);
  const [filterProp, setFilterProp] = useState(startCondition?.prop ?? "");
  const [filterOp, setFilterOp] = useState<string>(startCondition?.op ?? "eq");
  const [filterValue, setFilterValue] = useState(
    startCondition?.value === undefined ? "" : String(startCondition.value),
  );
  const [op, setOp] = useState<AssertOp>(startAssertion?.op ?? "lt");
  const [threshold, setThreshold] = useState(
    startAssertion === undefined ? "" : String(startAssertion.value),
  );
  const bases = useApiQuery("listBases", { workspaceId });
  const base = useApiQuery("getBase", { workspaceId, baseId }, { enabled: baseId !== "", retry: false });
  const refresh = () => [{ method: "listWikiWatchers" as const, args: { workspaceId } }];
  const create = useApiMutation("createWikiWatcher", { invalidates: refresh, onSuccess: onClose });
  const update = useApiMutation("updateWikiWatcher", { invalidates: refresh, onSuccess: onClose });
  const failure = (create.isError ? create.error : undefined) ?? (update.isError ? update.error : undefined);

  const table = base.data?.tables.find((each) => each.id === start?.tableId) ?? base.data?.tables[0];
  const defs = table?.defs ?? [];
  const numbers = defs.filter((def) => def.type === "number");
  const filterable = defs.filter((def) => kindOf(def) !== undefined);
  const filterDef = filterable.find((def) => def.id === filterProp);
  const filterKind = filterDef === undefined ? undefined : kindOf(filterDef);
  const ops: readonly FilterOp[] = filterKind === undefined ? [] : FILTER_OPS[filterKind];
  const unary = UNARY.includes(filterOp);
  const filterNumber = filterKind === "number" && !unary ? readNumber(filterValue) : undefined;
  // The saved condition the form can show: one on a text or number column, with a condition it writes. Any other
  // (several conditions, a Status column, a column gone) stays as saved until removed.
  const startDef = filterable.find((def) => def.id === startCondition?.prop);
  const startKind = startDef === undefined ? undefined : kindOf(startDef);
  const startShown =
    startKind !== undefined && FILTER_OPS[startKind].some((each) => each === startCondition?.op);
  const kept = !filterTouched && savedFilter !== null && !startShown;
  const formFilter: BaseFilter | null =
    filterDef === undefined
      ? null
      : {
          prop: filterDef.id,
          op: filterOp,
          ...(!unary && filterKind === "number" && filterNumber !== undefined && { value: filterNumber }),
          ...(!unary && filterKind === "text" && { value: filterValue }),
        };
  const filter = filterTouched ? formFilter : savedFilter;
  const filterValid =
    !filterTouched ||
    filterDef === undefined ||
    (ops.some((each) => each === filterOp) &&
      (unary || (filterKind === "number" ? filterNumber !== undefined : filterValue.trim() !== "")));
  const touchFilter = () => setFilterTouched(true);
  const value = readNumber(threshold);
  // The Base's columns are what the form is checked against: nothing is saved before they are read.
  const ready =
    name.trim() !== "" &&
    base.isSuccess &&
    (agg === "count" || prop !== "") &&
    filterValid &&
    value !== undefined &&
    !create.isPending &&
    !update.isPending;

  const submit = () => {
    if (!ready || value === undefined) return;
    const query = queryFor({
      agg,
      ...(start?.tableId !== undefined && { tableId: start.tableId }),
      ...(agg !== "count" && { prop }),
      filter,
    });
    const assertion: WikiWatcherAssertion = { op, value };
    if (watcher === undefined) {
      create.mutate({
        workspaceId,
        body: { name: name.trim(), databaseId: baseId, pageId: page.slug, query, assertion },
      });
      return;
    }
    // Only what changed: a new condition re-arms the watcher and is checked at once on the server.
    const body = {
      ...(name.trim() !== watcher.name && { name: name.trim() }),
      ...(start !== undefined && !sameJson(query, queryFor(start)) && { query }),
      ...(!sameJson(assertion, startAssertion) && { assertion }),
    };
    if (Object.keys(body).length === 0) onClose();
    else update.mutate({ workspaceId, watcherId: watcher.id, body });
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        size="md"
        title={
          watcher === undefined ? t("watchers.newTitle") : t("watchers.editTitle", { name: watcher.name })
        }
        closeLabel={common("action.close")}
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>
              {common("action.cancel")}
            </Button>
            <Button
              variant="primary"
              type="submit"
              form="wiki-watcher-form"
              disabled={!ready}
              loading={create.isPending || update.isPending}
            >
              {watcher === undefined ? t("watchers.create") : t("watchers.save")}
            </Button>
          </>
        }
      >
        <form
          id="wiki-watcher-form"
          className="wiki-watcher-form"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <p className="wiki-watcher-form__lead">{t("watchers.lead")}</p>
          <Field label={t("watchers.name")} required>
            <Input
              value={name}
              maxLength={NAME_MAX}
              autoFocus
              onChange={(changed) => setName(changed.target.value)}
            />
          </Field>
          <Field label={t("watchers.base")} {...(watcher !== undefined && { hint: t("watchers.baseFixed") })}>
            <Select
              value={baseId}
              disabled={watcher !== undefined}
              placeholder={t("watchers.basePick")}
              onValueChange={(next) => {
                setBaseId(next);
                setProp("");
                setFilterProp("");
                touchFilter();
              }}
            >
              {(bases.data ?? []).map((each) => (
                <SelectItem key={each.id} value={each.id}>
                  {each.title}
                </SelectItem>
              ))}
              {watcher !== undefined && !(bases.data ?? []).some((each) => each.id === baseId) && (
                <SelectItem value={baseId}>{t("watchers.baseHidden")}</SelectItem>
              )}
            </Select>
          </Field>
          <div className="wiki-watcher-form__row">
            <Field label={t("watchers.agg")}>
              <Select
                value={agg}
                onValueChange={(next) => setAgg(AGGS.find((each) => each === next) ?? "count")}
              >
                {AGGS.map((each) => (
                  <SelectItem key={each} value={each}>
                    {t(`watchers.agg.${each}`)}
                  </SelectItem>
                ))}
              </Select>
            </Field>
            {agg !== "count" && (
              <Field
                label={t("watchers.prop")}
                {...(baseId !== "" &&
                  base.isSuccess &&
                  numbers.length === 0 && { error: t("watchers.noNumber") })}
              >
                <Select value={prop} onValueChange={setProp} placeholder={t("watchers.propPick")}>
                  {numbers.map((def) => (
                    <SelectItem key={def.id} value={def.id}>
                      {def.name}
                    </SelectItem>
                  ))}
                </Select>
              </Field>
            )}
          </div>
          <fieldset className="wiki-watcher-form__filter">
            <legend className="wiki-watcher-form__legend">{t("watchers.filter")}</legend>
            {kept ? (
              <p className="wiki-watcher-form__lead">
                {t("watchers.filterSaved")}{" "}
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    touchFilter();
                    setFilterProp("");
                  }}
                >
                  {t("watchers.filterRemove")}
                </Button>
              </p>
            ) : (
              <div className="wiki-watcher-form__row">
                <Field label={t("watchers.filterProp")}>
                  <Select
                    value={filterProp === "" ? NONE : filterProp}
                    onValueChange={(next) => {
                      touchFilter();
                      setFilterProp(next === NONE ? "" : next);
                      setFilterOp("eq");
                      setFilterValue("");
                    }}
                  >
                    <SelectItem value={NONE}>{t("watchers.filterNone")}</SelectItem>
                    {filterable.map((def) => (
                      <SelectItem key={def.id} value={def.id}>
                        {def.name}
                      </SelectItem>
                    ))}
                  </Select>
                </Field>
                {filterDef !== undefined && (
                  <>
                    <Field label={t("watchers.filterOpLabel")}>
                      <Select
                        value={filterOp}
                        onValueChange={(next) => {
                          touchFilter();
                          setFilterOp(next);
                        }}
                      >
                        {ops.map((each) => (
                          <SelectItem key={each} value={each}>
                            {t(`watchers.filterOp.${each}`)}
                          </SelectItem>
                        ))}
                      </Select>
                    </Field>
                    {!unary && (
                      <Field
                        label={t("watchers.filterValue")}
                        {...(filterKind === "number" &&
                          filterValue.trim() !== "" &&
                          filterNumber === undefined && { error: t("watchers.numberWrong") })}
                      >
                        <Input
                          value={filterValue}
                          inputMode={filterKind === "number" ? "decimal" : "text"}
                          onChange={(changed) => {
                            touchFilter();
                            setFilterValue(changed.target.value);
                          }}
                        />
                      </Field>
                    )}
                  </>
                )}
              </div>
            )}
          </fieldset>
          <div className="wiki-watcher-form__row">
            <Field label={t("watchers.assert")}>
              <Select
                value={op}
                onValueChange={(next) => setOp(ASSERT_OPS.find((each) => each === next) ?? "lt")}
              >
                {ASSERT_OPS.map((each) => (
                  <SelectItem key={each} value={each}>
                    {t(`watchers.op.${each}`)}
                  </SelectItem>
                ))}
              </Select>
            </Field>
            <Field
              label={t("watchers.threshold")}
              {...(threshold.trim() !== "" && value === undefined && { error: t("watchers.numberWrong") })}
            >
              <Input
                value={threshold}
                inputMode="decimal"
                onChange={(changed) => setThreshold(changed.target.value)}
              />
            </Field>
          </div>
          {baseId !== "" && base.isError && (
            <Callout
              tone="danger"
              role="alert"
              title={t("watchers.baseFailed")}
              actions={
                <Button size="sm" onClick={() => void base.refetch()}>
                  {common("action.retry")}
                </Button>
              }
            />
          )}
          {failure != null && (
            <Callout tone="danger" role="alert">
              {describe(failure)}
            </Callout>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}
