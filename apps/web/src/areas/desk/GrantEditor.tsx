import { useApiQuery } from "@vanr/client/react";
import type * as T from "@vanr/contract";
import * as UI from "@vanr/ui";
import { Plus, Trash2 } from "lucide-react";
import { useMessages } from "../../i18n/react.tsx";
import {
  isDerivedColumn,
  isSearchableColumn,
  MAX_BASES,
  MAX_CALENDARS,
  MAX_COLUMNS,
  MAX_VIEWS,
} from "./deskRuntime.ts";

const toggle = (xs: readonly string[], x: string, on: boolean) =>
  on ? (xs.includes(x) ? [...xs] : [...xs, x]) : xs.filter((y) => y !== x);

/**
 * What the bridge's runtime may read: chosen views and columns of a few Bases, and the free/busy slots of a few
 * calendars. Never the workspace at large.
 */
export function GrantEditor({
  workspaceId,
  bases,
  calendarIds,
  onBasesChange,
  onCalendarsChange,
}: {
  workspaceId: string;
  bases: T.DeskBaseGrant[];
  calendarIds: string[];
  onBasesChange: (next: T.DeskBaseGrant[]) => void;
  onCalendarsChange: (next: string[]) => void;
}) {
  const t = useMessages("desk");
  const basesQuery = useApiQuery("listBases", { workspaceId });
  const calendarsQuery = useApiQuery("listOutsideCalendars", { workspaceId });
  const available = (basesQuery.data ?? []).filter((b) => b.kind === "database" && b.tableId !== null);
  const calendars = calendarsQuery.data ?? [];
  const granted = new Set(bases.map((g) => g.databaseId));
  const nextBase = available.find((b) => !granted.has(b.id));

  const replace = (i: number, grant: T.DeskBaseGrant) =>
    onBasesChange(bases.map((g, j) => (j === i ? grant : g)));

  return (
    <section className="desk-grid" aria-label={t("deskRuntime.grants.section")}>
      <h3 className="desk-strong desk-section-title">{t("deskRuntime.grants.section")}</h3>
      <p className="desk-sm desk-muted">{t("deskRuntime.grants.lead")}</p>

      <div className="desk-grid">
        <span className="desk-strong desk-sm">{t("deskRuntime.grants.bases")}</span>
        {bases.length === 0 && <p className="desk-sm desk-muted">{t("deskRuntime.grants.basesNone")}</p>}
        <ul className="desk-list desk-grid" aria-label={t("deskRuntime.grants.bases")}>
          {bases.map((g, i) => (
            <BaseGrantRow
              key={g.databaseId || `new-${i}`}
              workspaceId={workspaceId}
              grant={g}
              choices={available.filter((b) => b.id === g.databaseId || !granted.has(b.id))}
              onChange={(next) => replace(i, next)}
              onRemove={() => onBasesChange(bases.filter((_, j) => j !== i))}
            />
          ))}
        </ul>
        <div className="desk-row">
          <UI.Button
            size="sm"
            variant="secondary"
            icon={<UI.Icon icon={Plus} size="sm" />}
            disabled={!nextBase || bases.length >= MAX_BASES}
            onClick={() =>
              nextBase && onBasesChange([...bases, { databaseId: nextBase.id, viewIds: [], columns: [] }])
            }
          >
            {t("deskRuntime.grants.addBase")}
          </UI.Button>
        </div>
      </div>

      <fieldset className="desk-fieldset desk-grid">
        <legend className="desk-strong desk-sm">{t("deskRuntime.grants.calendars")}</legend>
        <p className="desk-sm desk-muted">{t("deskRuntime.grants.calendarsHint")}</p>
        {calendars.length === 0 ? (
          <p className="desk-sm desk-muted">{t("deskRuntime.grants.calendarsNone")}</p>
        ) : (
          <div className="desk-grid">
            {calendars.map((c) => {
              const on = calendarIds.includes(c.id);
              return (
                <UI.Checkbox
                  key={c.id}
                  label={c.name}
                  checked={on}
                  disabled={!on && calendarIds.length >= MAX_CALENDARS}
                  onCheckedChange={(v) => onCalendarsChange(toggle(calendarIds, c.id, v === true))}
                />
              );
            })}
          </div>
        )}
      </fieldset>
    </section>
  );
}

function BaseGrantRow({
  workspaceId,
  grant,
  choices,
  onChange,
  onRemove,
}: {
  workspaceId: string;
  grant: T.DeskBaseGrant;
  choices: readonly T.BaseSummary[];
  onChange: (next: T.DeskBaseGrant) => void;
  onRemove: () => void;
}) {
  const t = useMessages("desk");
  const baseQuery = useApiQuery(
    "getBase",
    { workspaceId, baseId: grant.databaseId },
    { enabled: grant.databaseId !== "" },
  );
  const base = baseQuery.data;
  const table = base?.tables.find((tb) => tb.id === base.tableId);
  const views = (base?.views ?? []).filter((v) => v.tableId === table?.id);
  const columns = (table?.defs ?? []).filter((d) => !isDerivedColumn(d));
  const title = choices.find((b) => b.id === grant.databaseId)?.title ?? base?.title ?? grant.databaseId;
  const searchable = columns.some((d) => isSearchableColumn(d) && grant.columns.includes(d.id));

  return (
    <li className="desk-grant desk-grid" aria-label={title}>
      <div className="desk-row desk-wrap desk-between">
        <UI.Select
          size="sm"
          aria-label={t("deskRuntime.grants.base")}
          value={grant.databaseId}
          onValueChange={(v) => onChange({ databaseId: v, viewIds: [], columns: [] })}
        >
          {choices.map((b) => (
            <UI.SelectItem key={b.id} value={b.id}>
              {b.title}
            </UI.SelectItem>
          ))}
        </UI.Select>
        <UI.Button
          size="sm"
          variant="ghost"
          icon={<UI.Icon icon={Trash2} size="sm" />}
          aria-label={t("deskRuntime.grants.removeBase", { name: title })}
          onClick={onRemove}
        >
          {t("deskRuntime.grants.remove")}
        </UI.Button>
      </div>
      {baseQuery.isPending ? (
        <UI.Skeleton />
      ) : baseQuery.isError ? (
        <p className="desk-tone desk-sm" data-tone="bad">
          {t("deskRuntime.grants.baseFailed")}
        </p>
      ) : (
        <>
          <fieldset className="desk-fieldset desk-grid">
            <legend className="desk-sm desk-muted">{t("deskRuntime.grants.views")}</legend>
            <div className="desk-row desk-wrap">
              {views.map((v) => {
                const on = grant.viewIds.includes(v.id);
                return (
                  <UI.Chip
                    key={v.id}
                    selected={on}
                    disabled={!on && grant.viewIds.length >= MAX_VIEWS}
                    onSelectedChange={(sel) =>
                      onChange({ ...grant, viewIds: toggle(grant.viewIds, v.id, sel) })
                    }
                  >
                    {v.name}
                  </UI.Chip>
                );
              })}
            </div>
          </fieldset>
          <fieldset className="desk-fieldset desk-grid">
            <legend className="desk-sm desk-muted">{t("deskRuntime.grants.columns")}</legend>
            <div className="desk-row desk-wrap">
              {columns.map((d) => {
                const on = grant.columns.includes(d.id);
                return (
                  <UI.Chip
                    key={d.id}
                    selected={on}
                    disabled={!on && grant.columns.length >= MAX_COLUMNS}
                    onSelectedChange={(sel) =>
                      onChange({ ...grant, columns: toggle(grant.columns, d.id, sel) })
                    }
                  >
                    {d.name}
                  </UI.Chip>
                );
              })}
            </div>
          </fieldset>
          {(grant.viewIds.length === 0 || grant.columns.length === 0) && (
            <p className="desk-tone desk-sm" data-tone="warn">
              {t("deskRuntime.grants.pickBoth")}
            </p>
          )}
          {grant.columns.length > 0 && !searchable && (
            <p className="desk-tone desk-sm" data-tone="warn">
              {t("deskRuntime.grants.needsText")}
            </p>
          )}
        </>
      )}
    </li>
  );
}
