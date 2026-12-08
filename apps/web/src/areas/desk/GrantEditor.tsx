import { useApiQuery } from "@vanr/client/react";
import type * as T from "@vanr/contract";
import * as UI from "@vanr/ui";
import { Plus, Trash2 } from "lucide-react";
import { type ReactNode, useEffect } from "react";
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
 * calendars. Never the workspace at large. The calendars offered are those the bound sector's members connected,
 * whoever the admin is, and a Base the sector can't reach says so. Every granted id stays visible and removable,
 * also one the sector can't read (a calendar of someone outside it, or one deleted, view or column gone).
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
  const sector = useApiQuery("listSectors", { workspaceId, query: {} }).data?.find((s) => s.id === sectorId);
  const resources = useApiQuery(
    "getDeskSectorResources",
    { workspaceId, sectorId: sectorId ?? "" },
    { enabled: sectorId !== null },
  );
  const available = (basesQuery.data ?? []).filter((b) => b.kind === "database" && b.tableId !== null);
  const calendars = resources.data?.calendars ?? [];
  const listed = new Set(calendars.map((c) => c.id));
  // Granted, but not a calendar of the sector's members: someone outside it, or one deleted since.
  const others = sectorId === null || resources.isSuccess ? calendarIds.filter((id) => !listed.has(id)) : [];
  const reachable = resources.isSuccess ? new Set(resources.data.reachableBaseIds) : null;
  const granted = new Set(bases.map((g) => g.databaseId));
  const nextBase = available.find((b) => !granted.has(b.id));

  const replace = (i: number, grant: T.DeskBaseGrant) =>
    onBasesChange(bases.map((g, j) => (j === i ? grant : g)));

  let calendarChoices: ReactNode;
  if (sectorId === null)
    calendarChoices = <p className="desk-sm desk-muted">{t("deskRuntime.grants.calendarsNeedSector")}</p>;
  else if (resources.isPending) calendarChoices = <UI.Skeleton />;
  else if (resources.isError)
    calendarChoices = (
      <div className="desk-row desk-wrap">
        <p className="desk-tone desk-sm" data-tone="bad">
          {t("deskRuntime.grants.resourcesFailed")}
        </p>
        <UI.Button size="sm" variant="ghost" onClick={() => void resources.refetch()}>
          {t("deskRuntime.grants.retry")}
        </UI.Button>
      </div>
    );
  else if (calendars.length === 0)
    calendarChoices = <p className="desk-sm desk-muted">{t("deskRuntime.grants.calendarsNone")}</p>;
  else
    calendarChoices = calendars.map((c) => {
      const on = calendarIds.includes(c.id);
      return (
        <UI.Checkbox
          key={c.id}
          label={c.name}
          hint={
            c.ownerUserId === me?.user.id
              ? t("deskRuntime.grants.calendarMine")
              : t("deskRuntime.grants.calendarOwner", { name: c.ownerName })
          }
          checked={on}
          disabled={!on && calendarIds.length >= MAX_CALENDARS}
          onCheckedChange={(v) => onCalendarsChange(toggle(calendarIds, c.id, v === true))}
        />
      );
    });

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
              outsideSector={
                sector && reachable && g.databaseId !== "" && !reachable.has(g.databaseId)
                  ? sector.name
                  : null
              }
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
        <div className="desk-grid">
          {calendarChoices}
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
      </fieldset>
    </section>
  );
}

function BaseGrantRow({
  workspaceId,
  grant,
  choices,
  outsideSector,
  onChange,
  onRemove,
  onStatus,
}: {
  workspaceId: string;
  grant: T.DeskBaseGrant;
  choices: readonly T.BaseSummary[];
  /** The bound sector's name when it neither owns this Base nor holds a grant on it. */
  outsideSector: string | null;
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
      {outsideSector && (
        <p className="desk-tone desk-sm" data-tone="warn">
          {t("deskRuntime.grants.baseOutsideSector", { sector: outsideSector })}
        </p>
      )}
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
