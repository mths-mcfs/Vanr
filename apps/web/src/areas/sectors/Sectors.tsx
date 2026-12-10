// The sectors: one group with a row per sector (its tone and icon, its name, what it does, and "paused"
// while its kill switch holds it), and the archived ones in a quiet group below. Creating a sector is the
// screen's one action, for an admin: its form opens at `?new=1`, so it has an address and back closes it.
//
// The server's archived list holds every sector, live ones too: one call fills both groups.
import { useApiQuery } from "@vanr/client/react";
import { can, type Sector } from "@vanr/contract";
import { Button, ErrorState, Group, Input, Row, Screen, StatusBadge, Tile } from "@vanr/ui";
import { Plus } from "lucide-react";
import { useState } from "react";
import { z } from "zod";
import { AppLink, useGo, useRouteParams, useSearch } from "../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle, useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useMe } from "./access.ts";
import { NewSector } from "./NewSector.tsx";
import { filterSectors, iconOf, isArchived, isPaused, NAME_MAX, toneOf } from "./shared.ts";

/** From this many sectors on, a search narrows the list; below it the whole list fits in a glance. */
const SEARCH_FROM = 8;

const ScreenSearch = z.object({ new: z.literal("1").optional() });
const LIST_ONLY: z.infer<typeof ScreenSearch> = {};

export function SectorsScreen() {
  const { workspaceId } = useRouteParams("sectors");
  return <SectorsView key={workspaceId} workspaceId={workspaceId} />;
}

function SectorsView({ workspaceId }: { workspaceId: string }) {
  const admin = can(useMe(workspaceId).role, "configure");
  const creating = useSearch(ScreenSearch, LIST_ONLY).new === "1";
  // Only an admin creates a sector: anyone else who opens the form's address gets the list.
  return admin && creating ? (
    <NewSector workspaceId={workspaceId} />
  ) : (
    <SectorList workspaceId={workspaceId} admin={admin} />
  );
}

function SectorList({ workspaceId, admin }: { workspaceId: string; admin: boolean }) {
  const t = useMessages("sectors");
  const shell = useMessages("shell");
  const go = useGo();
  const [search, setSearch] = useState("");
  useDocumentTitle(shell("route.sectors"));
  const list = useApiQuery("listSectors", { workspaceId, query: { archived: "1" } });

  // The screen's heading, in every state, for assistive tech and the outline: the screen shows no title.
  const heading = <h1 className="vr-visually-hidden">{shell("route.sectors")}</h1>;

  if (list.data === undefined) {
    return (
      <>
        {heading}
        {list.isError ? (
          <ScreenError
            title={t("list.failed")}
            error={list.error}
            onRetry={() => void list.refetch()}
            namespace="sectors"
          />
        ) : (
          <ScreenLoading />
        )}
      </>
    );
  }

  const searchable = list.data.length >= SEARCH_FROM;
  const shown = filterSectors(list.data, searchable ? search : "");
  const live = shown.filter((sector) => !isArchived(sector));
  const archived = shown.filter(isArchived);
  return (
    <Screen className="sectors">
      {heading}
      {(admin || searchable) && (
        <div className="sectors__bar">
          {searchable && (
            <Input
              type="search"
              className="sectors__search"
              aria-label={t("list.search")}
              placeholder={t("list.search")}
              value={search}
              maxLength={NAME_MAX}
              onChange={(event) => setSearch(event.target.value)}
            />
          )}
          {admin && (
            <Button
              variant="primary"
              className="sectors__create"
              icon={<Plus size={16} />}
              onClick={() => void go("sectors", { workspaceId }, { search: { new: "1" } })}
            >
              {t("list.create")}
            </Button>
          )}
        </div>
      )}
      {list.data.length === 0 ? (
        <p className="sectors__note">{t(admin ? "list.empty.admin" : "list.empty.member")}</p>
      ) : shown.length === 0 ? (
        <p className="sectors__note">{t("list.noMatch")}</p>
      ) : (
        <>
          {live.length > 0 && (
            <Group list aria-label={shell("route.sectors")}>
              {live.map((sector) => (
                <SectorRow key={sector.id} workspaceId={workspaceId} sector={sector} />
              ))}
            </Group>
          )}
          {archived.length > 0 && (
            <Group list label={t("list.archived")}>
              {archived.map((sector) => (
                <SectorRow key={sector.id} workspaceId={workspaceId} sector={sector} />
              ))}
            </Group>
          )}
        </>
      )}
    </Screen>
  );
}

/** A sector as one row: its tile, its name over what it does, and "paused" only while it is held. */
function SectorRow({ workspaceId, sector }: { workspaceId: string; sector: Sector }) {
  const t = useMessages("sectors");
  // An archived sector sits under its own label: saying it again on the row adds nothing.
  const paused = isPaused(sector) && !isArchived(sector);
  return (
    <Row
      className="sectors__row"
      leading={<Tile tone={toneOf(sector.id)} icon={iconOf(sector)} size="sm" />}
      title={
        <>
          <span className="sectors__name">{sector.name}</span>
          {sector.description !== "" && <span className="sectors__about">{sector.description}</span>}
        </>
      }
      {...(paused && { value: t("list.paused") })}
      link={<AppLink route="sector" params={{ workspaceId, sectorId: sector.id }} />}
    />
  );
}

/** A screen that could not load, still under its own heading. */
export function PageError({
  heading,
  title,
  error,
  onRetry,
}: {
  heading: string;
  title: string;
  error: unknown;
  onRetry: () => void;
}) {
  const common = useMessages("common");
  const describe = useErrorMessage("sectors");
  return (
    <div className="page">
      <h1 className="page__title">{heading}</h1>
      <ErrorState
        title={title}
        description={describe(error)}
        action={<Button onClick={onRetry}>{common("action.retry")}</Button>}
      />
    </div>
  );
}

/** Running, held by its kill switch, or archived: in words and with the matching mark. */
export function SectorState({ sector }: { sector: Sector }) {
  const t = useMessages("sectors");
  if (isArchived(sector)) return <StatusBadge status="done" label={t("state.archived")} />;
  return isPaused(sector) ? (
    <StatusBadge status="paused" label={t("state.paused")} />
  ) : (
    <StatusBadge status="running" label={t("state.running")} />
  );
}
