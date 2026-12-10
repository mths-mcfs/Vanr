import { useApiQuery } from "@vanr/client/react";
import type * as T from "@vanr/contract";
import * as UI from "@vanr/ui";
import { Plus } from "lucide-react";
import { type ReactNode, useEffect } from "react";
import { useMessages } from "../../i18n/react.tsx";
import { useSession } from "../../session/react.tsx";
import {
  ALWAYS_ON_TOOL,
  type BaseGrantStatus,
  baseGrantStatus,
  DESK_TOOLS,
  type DeskTool,
  isDerivedColumn,
  MAX_BASES,
  MAX_CALENDARS,
  MAX_COLUMNS,
  MAX_VIEWS,
  staleOf,
} from "./deskRuntime.ts";

const toggle = (xs: readonly string[], x: string, on: boolean) =>
  on ? (xs.includes(x) ? [...xs] : [...xs, x]) : xs.filter((y) => y !== x);

/** What a tool needs granted before the runtime offers it, as a message key. */
const NEEDS: Partial<Record<DeskTool, "bases" | "calendars" | "intake">> = {
  catalog_search: "bases",
  calendar_check: "calendars",
  trigger_sector_process: "intake",
};

/** A sentence under a group: a warning (warn), a failure (bad) or plain. */
function Note({ tone, children }: { tone?: "warn" | "bad"; children: ReactNode }) {
  return (
    <p className="bridges-note" data-tone={tone}>
      {children}
    </p>
  );
}

/** The customer-service actions the bridge may take on its own, as switch rows. A person is always one handoff away. */
export function ToolGrants({
  tools,
  has,
  onToolsChange,
}: {
  tools: DeskTool[];
  /**
   * What is granted, so a tool switched on without it can say so. `intake`: an active intake process; one that
   * isn't active (or couldn't be checked) is `intakeInactive`.
   */
  has: { bases: boolean; calendars: boolean; intake: boolean; intakeInactive: boolean };
  onToolsChange: (next: DeskTool[]) => void;
}) {
  const t = useMessages("desk");
  return (
    <>
      <UI.Group label={t("deskRuntime.tools.label")} className="bridges-wrap">
        {DESK_TOOLS.map((tool) => {
          const always = tool === ALWAYS_ON_TOOL;
          const on = always || tools.includes(tool);
          const need = NEEDS[tool];
          const missing = on && need !== undefined && !has[need];
          const needKey = need === "intake" && has.intakeInactive ? "intakeInactive" : need;
          return (
            <UI.SwitchRow
              key={tool}
              title={t(`deskRuntime.tool.${tool}`)}
              detail={
                always ? (
                  t("deskRuntime.tools.alwaysOn")
                ) : missing && needKey ? (
                  <span className="bridges-tone" data-tone="warn">
                    {t(`deskRuntime.toolNeeds.${needKey}`)}
                  </span>
                ) : undefined
              }
              checked={on}
              disabled={always}
              onCheckedChange={(v) => onToolsChange(v ? [...tools, tool] : tools.filter((x) => x !== tool))}
            />
          );
        })}
      </UI.Group>
      <Note>{t("deskRuntime.tools.lead")}</Note>
    </>
  );
}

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
  const grantable = available.filter((b) => !granted.has(b.id));

  const calendarRows = calendars.map((c) => {
    const on = calendarIds.includes(c.id);
    return (
      <UI.SwitchRow
        key={c.id}
        title={c.name}
        detail={
          c.ownerUserId === me?.user.id
            ? t("deskRuntime.grants.calendarMine")
            : t("deskRuntime.grants.calendarOwner", { name: c.ownerName })
        }
        checked={on}
        disabled={!on && calendarIds.length >= MAX_CALENDARS}
        onCheckedChange={(v) => onCalendarsChange(toggle(calendarIds, c.id, v))}
      />
    );
  });
  const otherRows = others.map((id) => (
    <UI.SwitchRow
      key={id}
      title={t("deskRuntime.grants.calendarOther")}
      detail={id}
      checked
      onCheckedChange={(v) => onCalendarsChange(toggle(calendarIds, id, v))}
    />
  ));

  let calendarNote: ReactNode = null;
  if (sectorId === null) calendarNote = null;
  else if (resources.isPending) calendarNote = <UI.Skeleton />;
  else if (resources.isError)
    calendarNote = (
      <div className="bridges-note-row">
        <Note tone="bad">{t("deskRuntime.grants.resourcesFailed")}</Note>
        <UI.Button size="sm" variant="quiet" onClick={() => void resources.refetch()}>
          {t("deskRuntime.grants.retry")}
        </UI.Button>
      </div>
    );
  else if (calendars.length === 0) calendarNote = <Note>{t("deskRuntime.grants.calendarsNone")}</Note>;

  return (
    <>
      {bases.map((g, i) => (
        <BaseGrant
          key={g.databaseId}
          workspaceId={workspaceId}
          grant={g}
          title={available.find((b) => b.id === g.databaseId)?.title}
          outsideSector={sector && reachable && !reachable.has(g.databaseId) ? sector.name : null}
          onChange={(next) => onBasesChange(bases.map((each, j) => (j === i ? next : each)))}
          onRemove={() => onBasesChange(bases.filter((_, j) => j !== i))}
          onStatus={onBaseStatus}
        />
      ))}
      {bases.length === 0 && (
        <UI.GroupLabel as="h3" className="bridges-label">
          {t("deskRuntime.grants.bases")}
        </UI.GroupLabel>
      )}
      <div className="bridges-note-row">
        {bases.length === 0 && <Note>{t("deskRuntime.grants.basesNone")}</Note>}
        <UI.Menu>
          <UI.MenuTrigger asChild>
            <UI.Button
              size="sm"
              variant="quiet"
              icon={<UI.Icon icon={Plus} size="sm" />}
              disabled={grantable.length === 0 || bases.length >= MAX_BASES}
            >
              {t("deskRuntime.grants.addBase")}
            </UI.Button>
          </UI.MenuTrigger>
          <UI.MenuContent>
            {grantable.map((b) => (
              <UI.MenuItem
                key={b.id}
                onSelect={() => onBasesChange([...bases, { databaseId: b.id, viewIds: [], columns: [] }])}
              >
                {b.title}
              </UI.MenuItem>
            ))}
          </UI.MenuContent>
        </UI.Menu>
      </div>

      {sectorId === null && otherRows.length === 0 ? (
        // No sector, no calendars to choose: one sentence says why.
        <Note>{t("deskRuntime.grants.calendarsNeedSector")}</Note>
      ) : (
        <>
          {calendarRows.length + otherRows.length > 0 ? (
            <UI.Group label={t("deskRuntime.grants.calendars")}>
              {calendarRows}
              {otherRows}
            </UI.Group>
          ) : (
            <UI.GroupLabel as="h3" className="bridges-label">
              {t("deskRuntime.grants.calendars")}
            </UI.GroupLabel>
          )}
          {calendarNote}
          {others.length > 0 && <Note>{t("deskRuntime.grants.calendarOtherHint")}</Note>}
          {calendarRows.length > 0 && <Note>{t("deskRuntime.grants.calendarsHint")}</Note>}
          {sectorId !== null && <Note>{t("deskRuntime.grants.reach")}</Note>}
        </>
      )}
    </>
  );
}

/** A granted Base as it is now, and where the grant stands against it, reported to the dialog. */
function useBaseGrant(
  workspaceId: string,
  grant: T.DeskBaseGrant,
  onStatus: (databaseId: string, status: BaseGrantStatus) => void,
) {
  const baseQuery = useApiQuery("getBase", { workspaceId, baseId: grant.databaseId });
  const status = baseGrantStatus(grant, {
    base: baseQuery.data,
    pending: baseQuery.isPending,
    failed: baseQuery.isError,
  });
  useEffect(() => onStatus(grant.databaseId, status), [onStatus, grant.databaseId, status]);
  return { baseQuery, status };
}

function BaseGrantCheck({
  workspaceId,
  grant,
  onStatus,
}: {
  workspaceId: string;
  grant: T.DeskBaseGrant;
  onStatus: (databaseId: string, status: BaseGrantStatus) => void;
}) {
  useBaseGrant(workspaceId, grant, onStatus);
  return null;
}

/**
 * Checks every granted Base without showing it, for the parts of the dialog that don't list the grants: the server
 * checks a changed config whole, so a save waits on every Base however the dialog was opened.
 */
export function BaseGrantChecks({
  workspaceId,
  bases,
  onStatus,
}: {
  workspaceId: string;
  bases: readonly T.DeskBaseGrant[];
  onStatus: (databaseId: string, status: BaseGrantStatus) => void;
}) {
  return bases.map((g) => (
    <BaseGrantCheck key={g.databaseId} workspaceId={workspaceId} grant={g} onStatus={onStatus} />
  ));
}

/** One granted Base: the views it may read, then the columns, each a switch; the grant ends with its removal. */
function BaseGrant({
  workspaceId,
  grant,
  title: listedTitle,
  outsideSector,
  onChange,
  onRemove,
  onStatus,
}: {
  workspaceId: string;
  grant: T.DeskBaseGrant;
  title: string | undefined;
  /** The bound sector's name when it neither owns this Base nor holds a grant on it. */
  outsideSector: string | null;
  onChange: (next: T.DeskBaseGrant) => void;
  onRemove: () => void;
  onStatus: (databaseId: string, status: BaseGrantStatus) => void;
}) {
  const t = useMessages("desk");
  const { baseQuery, status } = useBaseGrant(workspaceId, grant, onStatus);
  const base = baseQuery.data;
  const table = base?.tables.find((tb) => tb.id === base.tableId);
  const views = (base?.views ?? []).filter((v) => v.tableId === table?.id);
  const columns = (table?.defs ?? []).filter((d) => !isDerivedColumn(d));
  const title = listedTitle ?? base?.title ?? grant.databaseId;
  const stale = staleOf(grant, base);
  const columnName = (id: string) => {
    const def = table?.defs.find((d) => d.id === id);
    return def
      ? t("deskRuntime.grants.derivedColumn", { name: def.name })
      : t("deskRuntime.grants.staleColumn");
  };
  const remove = (
    <UI.GroupActions>
      <UI.Button
        size="sm"
        variant="quiet"
        aria-label={t("deskRuntime.grants.removeBase", { name: title })}
        onClick={onRemove}
      >
        {t("deskRuntime.grants.remove")}
      </UI.Button>
    </UI.GroupActions>
  );

  if (baseQuery.isPending)
    return (
      <>
        <UI.GroupLabel as="h3">{t("deskRuntime.grants.viewsOf", { name: title })}</UI.GroupLabel>
        <UI.Skeleton shape="block" />
      </>
    );
  if (baseQuery.isError)
    return (
      <UI.Group label={title}>
        <UI.Row kind="property" title={t("deskRuntime.grants.baseFailed")} />
        <UI.GroupActions>
          <UI.Button size="sm" variant="quiet" onClick={() => void baseQuery.refetch()}>
            {t("deskRuntime.grants.retry")}
          </UI.Button>
          <UI.Button
            size="sm"
            variant="quiet"
            aria-label={t("deskRuntime.grants.removeBase", { name: title })}
            onClick={onRemove}
          >
            {t("deskRuntime.grants.remove")}
          </UI.Button>
        </UI.GroupActions>
      </UI.Group>
    );

  return (
    <>
      <UI.Group label={t("deskRuntime.grants.viewsOf", { name: title })}>
        {views.map((v) => {
          const on = grant.viewIds.includes(v.id);
          return (
            <UI.SwitchRow
              key={v.id}
              title={v.name}
              checked={on}
              disabled={!on && grant.viewIds.length >= MAX_VIEWS}
              onCheckedChange={(sel) => onChange({ ...grant, viewIds: toggle(grant.viewIds, v.id, sel) })}
            />
          );
        })}
        {stale.viewIds.map((id) => (
          <UI.SwitchRow
            key={id}
            title={t("deskRuntime.grants.staleView")}
            detail={id}
            checked
            onCheckedChange={() => onChange({ ...grant, viewIds: toggle(grant.viewIds, id, false) })}
          />
        ))}
      </UI.Group>
      <UI.Group label={t("deskRuntime.grants.columnsOf", { name: title })}>
        {columns.map((d) => {
          const on = grant.columns.includes(d.id);
          return (
            <UI.SwitchRow
              key={d.id}
              title={d.name}
              checked={on}
              disabled={!on && grant.columns.length >= MAX_COLUMNS}
              onCheckedChange={(sel) => onChange({ ...grant, columns: toggle(grant.columns, d.id, sel) })}
            />
          );
        })}
        {stale.columns.map((id) => (
          <UI.SwitchRow
            key={id}
            title={columnName(id)}
            detail={id}
            checked
            onCheckedChange={() => onChange({ ...grant, columns: toggle(grant.columns, id, false) })}
          />
        ))}
        {remove}
      </UI.Group>
      {outsideSector && (
        <Note tone="warn">{t("deskRuntime.grants.baseOutsideSector", { sector: outsideSector })}</Note>
      )}
      {status === "stale" && <Note tone="bad">{t("deskRuntime.grants.staleNotice")}</Note>}
      {status === "incomplete" && <Note tone="warn">{t("deskRuntime.grants.pickBoth")}</Note>}
      {status === "needs_text" && <Note tone="bad">{t("deskRuntime.grants.needsText")}</Note>}
    </>
  );
}
