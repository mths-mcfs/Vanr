// The sectors hub: every part of the business as a card, with whether it runs or its kill switch holds
// it, and its monthly cap for whoever sees spend. Active and archived sectors are two views; a search
// narrows either. An admin creates a sector from here.
//
// The server's archived list holds every sector, live ones too: the archived view keeps only the archived.
import { useApiQuery } from "@vanr/client/react";
import { can, type Sector } from "@vanr/contract";
import {
  Button,
  EmptyState,
  ErrorState,
  Field,
  Input,
  SectorBadge,
  Skeleton,
  StatusBadge,
  Surface,
  Tabs,
  TabsList,
  TabsTrigger,
} from "@vanr/ui";
import { Plus } from "lucide-react";
import { useRef, useState } from "react";
import { AppLink, useRouteParams } from "../../app/navigation.tsx";
import { useDocumentTitle, useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useMe, useMoney } from "./access.ts";
import { NewSectorDialog } from "./NewSector.tsx";
import { filterSectors, isArchived, isPaused, NAME_MAX, toneOf } from "./shared.ts";

const VIEWS = ["active", "archived"] as const;
type View = (typeof VIEWS)[number];

export function SectorsScreen() {
  const { workspaceId } = useRouteParams("sectors");
  return <SectorsView key={workspaceId} workspaceId={workspaceId} />;
}

function SectorsView({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("sectors");
  const shell = useMessages("shell");
  const me = useMe(workspaceId);
  const admin = can(me.role, "configure");
  const seesSpend = can(me.role, "view_usage");
  const [view, setView] = useState<View>("active");
  const [search, setSearch] = useState("");
  const [creating, setCreating] = useState(false);
  // The button that opened the dialog: the focus goes back to it when the dialog closes.
  const opener = useRef<HTMLElement | null>(null);
  useDocumentTitle(shell("route.sectors"));
  const list = useApiQuery("listSectors", {
    workspaceId,
    ...(view === "archived" && { query: { archived: "1" as const } }),
  });

  const create = admin && (
    <Button
      variant="primary"
      icon={<Plus size={16} />}
      onClick={(event) => {
        opener.current = event.currentTarget;
        setCreating(true);
      }}
    >
      {t("list.create")}
    </Button>
  );

  if (list.isError && list.data === undefined) {
    return (
      <PageError
        heading={shell("route.sectors")}
        title={t("list.failed")}
        error={list.error}
        onRetry={() => void list.refetch()}
      />
    );
  }

  const inView = (list.data ?? []).filter((sector) => isArchived(sector) === (view === "archived"));
  const shown = filterSectors(inView, search);
  return (
    <div className="page page--wide sectors">
      <header className="sectors__head">
        <div className="sectors__lead">
          <h1 className="page__title">{shell("route.sectors")}</h1>
          <p className="page__muted">{t("list.intro")}</p>
        </div>
        {create}
      </header>
      <div className="sectors__tools">
        <Field label={t("list.search")} className="sectors__search">
          <Input
            type="search"
            value={search}
            maxLength={NAME_MAX}
            onChange={(event) => setSearch(event.target.value)}
          />
        </Field>
        <Tabs
          value={view}
          onValueChange={(value) => setView(VIEWS.find((each) => each === value) ?? "active")}
        >
          <TabsList aria-label={t("list.view")}>
            {VIEWS.map((each) => (
              <TabsTrigger key={each} value={each}>
                {t(`list.view.${each}`)}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>
      {list.data === undefined ? (
        <div className="sectors__loading" aria-busy="true">
          <Skeleton shape="block" />
          <Skeleton shape="block" />
        </div>
      ) : inView.length === 0 ? (
        <EmptyState
          className="page__narrow"
          title={t(`list.empty.${view}.title`)}
          description={t(admin ? `list.empty.${view}.admin` : `list.empty.${view}.body`)}
          {...(view === "active" && create !== false && { action: create })}
        />
      ) : shown.length === 0 ? (
        <p className="sectors__note">{t("list.noMatch")}</p>
      ) : (
        <ul className="sector-grid" aria-label={t(`list.view.${view}`)}>
          {shown.map((sector) => (
            <li key={sector.id}>
              <SectorCard workspaceId={workspaceId} sector={sector} seesSpend={seesSpend} />
            </li>
          ))}
        </ul>
      )}
      {creating && (
        <NewSectorDialog
          workspaceId={workspaceId}
          onClose={() => setCreating(false)}
          returnFocus={() => {
            if (opener.current?.isConnected) opener.current.focus();
          }}
        />
      )}
    </div>
  );
}

function SectorCard({
  workspaceId,
  sector,
  seesSpend,
}: {
  workspaceId: string;
  sector: Sector;
  seesSpend: boolean;
}) {
  const t = useMessages("sectors");
  const money = useMoney();
  const paused = isPaused(sector);
  return (
    <Surface as="article" variant="card" className="sector-card" aria-label={sector.name}>
      <div className="sector-card__head">
        <AppLink className="sector-card__link" route="sector" params={{ workspaceId, sectorId: sector.id }}>
          <SectorBadge
            name={sector.name}
            tone={toneOf(sector.id)}
            {...(paused && { pausedLabel: t("state.paused") })}
          />
        </AppLink>
        <SectorState sector={sector} />
      </div>
      {sector.description !== "" && <p className="sector-card__description">{sector.description}</p>}
      <dl className="sector-card__facts">
        {paused && (
          <div>
            <dt>{t("card.killSwitch")}</dt>
            <dd>{sector.pausedReason ?? t("card.noReason")}</dd>
          </div>
        )}
        {seesSpend && (
          <div>
            <dt>{t("card.budget")}</dt>
            <dd>
              {sector.budgetPerMonthUsd === null
                ? t("budget.noCap")
                : t("budget.perMonth", { money: money(sector.budgetPerMonthUsd) })}
            </dd>
          </div>
        )}
      </dl>
    </Surface>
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
