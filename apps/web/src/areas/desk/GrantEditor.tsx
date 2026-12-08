import { useApiQuery } from "@vanr/client/react";
import type * as T from "@vanr/contract";
import * as UI from "@vanr/ui";
import { Plus, Trash2 } from "lucide-react";
import { useEffect } from "react";
import { useMessages } from "../../i18n/react.tsx";
import { useSession } from "../../session/react.tsx";
import {
  type BaseGrantStatus,
  baseGrantStatus,
  isDerivedColumn,
  MAX_BASES,
  MAX_CALENDARS,
  MAX_COLUMNS,
  MAX_VIEWS,
  staleOf,
} from "./deskRuntime.ts";

const toggle = (xs: readonly string[], x: string, on: boolean) =>
  on ? (xs.includes(x) ? [...xs] : [...xs, x]) : xs.filter((y) => y !== x);

/**
 * What the bridge's runtime may read: chosen views and columns of a few Bases, and the free/busy slots of a few
 * calendars. Never the workspace at large. Every granted id stays visible and removable, also one this admin can't
 * list (a colleague's calendar) or that no longer exists (a deleted calendar, view or column).
 */
export function GrantEditor({
  workspaceId,
  sectorId,
  bases,
  calendarIds,
  onBasesChange,
  onCalendarsChange,
  onBaseStatus,
}: {
  workspaceId: string;
  /** The sector the bridge will answer for: the runtime reaches only what that sector may. */
  sectorId: string | null;
  bases: T.DeskBaseGrant[];
  calendarIds: string[];
  onBasesChange: (next: T.DeskBaseGrant[]) => void;
  onCalendarsChange: (next: string[]) => void;
  /** Where each granted Base stands against the Base as it is now. */
  onBaseStatus: (databaseId: string, status: BaseGrantStatus) => void;
}) {
  const t = useMessages("desk");
  const { me } = useSession();
  const basesQuery = useApiQuery("listBases", { workspaceId });
  const calendarsQuery = useApiQuery("listOutsideCalendars", { workspaceId });
  const sector = useApiQuery("listSectors", { workspaceId, query: {} }).data?.find((s) => s.id === sectorId);
  const sectorMembers = useApiQuery(
    "listSectorMembers",
    { workspaceId, sectorId: sectorId ?? "" },
    { enabled: sectorId !== null },
  ).data;
  const available = (basesQuery.data ?? []).filter((b) => b.kind === "database" && b.tableId !== null);
  const calendars = calendarsQuery.data ?? [];
  const listed = new Set(calendars.map((c) => c.id));
  // Granted, but not one of this admin's calendars: a colleague's, or one deleted since.
  const others = calendarsQuery.isSuccess ? calendarIds.filter((id) => !listed.has(id)) : [];
  const granted = new Set(bases.map((g) => g.databaseId));
  const nextBase = available.find((b) => !granted.has(b.id));
  // The runtime reads a calendar only when its owner is a member of the bound sector.
  const myId = me?.user.id;
  const outsideSector =
    sectorMembers !== undefined && myId !== undefined && !sectorMembers.some((m) => m.userId === myId);

  const replace = (i: number, grant: T.DeskBaseGrant) =>
    onBasesChange(bases.map((g, j) => (j === i ? grant : g)));

  return (
    <section className="desk-grid" aria-label={t("deskRuntime.grants.section")}>
      <h3 className="desk-strong desk-section-title">{t("deskRuntime.grants.section")}</h3>
      <p className="desk-sm desk-muted">{t("deskRuntime.grants.lead")}</p>
      <p className="desk-sm desk-muted">{t("deskRuntime.grants.reach")}</p>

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
              onStatus={onBaseStatus}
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
        {outsideSector && sector && calendars.some((c) => calendarIds.includes(c.id)) && (
          <p className="desk-tone desk-sm" data-tone="warn">
            {t("deskRuntime.grants.calendarOutsideSector", { sector: sector.name })}
          </p>
        )}
        {calendars.length === 0 && others.length === 0 ? (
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
            {others.map((id) => (
              <UI.Checkbox
                key={id}
                label={t("deskRuntime.grants.calendarOther")}
                hint={t("deskRuntime.grants.calendarOtherHint", { id })}
                checked
                onCheckedChange={(v) => onCalendarsChange(toggle(calendarIds, id, v === true))}
              />
            ))}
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
  onStatus,
}: {
  workspaceId: string;
  grant: T.DeskBaseGrant;
  choices: readonly T.BaseSummary[];
  onChange: (next: T.DeskBaseGrant) => void;
  onRemove: () => void;
  onStatus: (databaseId: string, status: BaseGrantStatus) => void;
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
  const stale = staleOf(grant, base);
  const status = baseGrantStatus(grant, { base, pending: baseQuery.isPending, failed: baseQuery.isError });
  useEffect(() => onStatus(grant.databaseId, status), [onStatus, grant.databaseId, status]);
  const columnName = (id: string) => {
    const def = table?.defs.find((d) => d.id === id);
    return def
      ? t("deskRuntime.grants.derivedColumn", { name: def.name })
      : t("deskRuntime.grants.staleColumn");
  };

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
        <div className="desk-row desk-wrap">
          <p className="desk-tone desk-sm" data-tone="bad">
            {t("deskRuntime.grants.baseFailed")}
          </p>
          <UI.Button size="sm" variant="ghost" onClick={() => void baseQuery.refetch()}>
            {t("deskRuntime.grants.retry")}
          </UI.Button>
        </div>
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
              {stale.viewIds.map((id) => (
                <UI.Chip
                  key={id}
                  data-tone="bad"
                  title={id}
                  removeLabel={t("deskRuntime.grants.removeItem", {
                    name: t("deskRuntime.grants.staleView"),
                  })}
                  onRemove={() => onChange({ ...grant, viewIds: toggle(grant.viewIds, id, false) })}
                >
                  {t("deskRuntime.grants.staleView")}
                </UI.Chip>
              ))}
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
              {stale.columns.map((id) => (
                <UI.Chip
                  key={id}
                  data-tone="bad"
                  title={id}
                  removeLabel={t("deskRuntime.grants.removeItem", { name: columnName(id) })}
                  onRemove={() => onChange({ ...grant, columns: toggle(grant.columns, id, false) })}
                >
                  {columnName(id)}
                </UI.Chip>
              ))}
            </div>
          </fieldset>
          {status === "stale" && (
            <p className="desk-tone desk-sm" data-tone="bad">
              {t("deskRuntime.grants.staleNotice")}
            </p>
          )}
          {status === "incomplete" && (
            <p className="desk-tone desk-sm" data-tone="warn">
              {t("deskRuntime.grants.pickBoth")}
            </p>
          )}
          {status === "needs_text" && (
            <p className="desk-tone desk-sm" data-tone="bad">
              {t("deskRuntime.grants.needsText")}
            </p>
          )}
        </>
      )}
    </li>
  );
}
