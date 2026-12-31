import type { SectorActivitySummary } from "@vanr/client";
import { useApiQuery } from "@vanr/client/react";
import { can, type Sector } from "@vanr/contract";
import { Button, ErrorState, Group, Input, Row, Screen, StatusBadge, Tile } from "@vanr/ui";
import { Plus } from "lucide-react";
import { useState } from "react";
import { z } from "zod";
import { AppLink, useGo, useRouteParams, useSearch } from "../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle, useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useMe, useMoney } from "./access.ts";
import { NewSector } from "./NewSector.tsx";
import { filterSectors, iconOf, isArchived, isPaused, NAME_MAX, toneOf } from "./shared.ts";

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
  const money = useMoney();
  const list = useApiQuery("listSectors", { workspaceId, query: { archived: "1" } });
  const summaries = useApiQuery("listSectorSummaries", { workspaceId }, { retry: false });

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
  const summaryById = new Map((summaries.data ?? []).map((item) => [item.sectorId, item]));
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
                <SectorRow
                  key={sector.id}
                  workspaceId={workspaceId}
                  sector={sector}
                  summary={summaryById.get(sector.id)}
                  money={money}
                />
              ))}
            </Group>
          )}
          {archived.length > 0 && (
            <Group list label={t("list.archived")}>
              {archived.map((sector) => (
                <SectorRow key={sector.id} workspaceId={workspaceId} sector={sector} money={money} />
              ))}
            </Group>
          )}
        </>
      )}
    </Screen>
  );
}

function sectorSignals(
  summary: SectorActivitySummary | undefined,
  paused: boolean,
  t: ReturnType<typeof useMessages<"sectors">>,
  money: (usd: number) => string,
): { key: string; text: string; tone?: "danger" | "decision" }[] {
  const signals: { key: string; text: string; tone?: "danger" | "decision" }[] = [];
  if (summary !== undefined) {
    if (summary.failed > 0) {
      signals.push({
        key: "failed",
        text: t("list.summary.failed", { count: summary.failed }),
        tone: "danger",
      });
    }
    if (summary.pendingDecisions > 0) {
      signals.push({
        key: "pending",
        text: summary.pendingDecisionsMore
          ? t("list.summary.pendingMore", { count: summary.pendingDecisions })
          : t("list.summary.pending", { count: summary.pendingDecisions }),
        tone: "decision",
      });
    }
    if (summary.spendUsd !== undefined && summary.spendUsd >= 0.005) {
      const cap = summary.capUsd;
      const hasCap = cap !== undefined && cap !== null;
      signals.push({
        key: "budget",
        text: hasCap
          ? t("list.summary.budget", { spent: money(summary.spendUsd), cap: money(cap) })
          : money(summary.spendUsd),
        ...(hasCap && summary.spendUsd >= cap && { tone: "danger" as const }),
      });
    }
  }
  if (paused) signals.push({ key: "paused", text: t("list.paused") });
  return signals;
}

function SectorRow({
  workspaceId,
  sector,
  summary,
  money,
}: {
  workspaceId: string;
  sector: Sector;
  summary?: SectorActivitySummary;
  money: (usd: number) => string;
}) {
  const t = useMessages("sectors");
  const paused = isPaused(sector) && !isArchived(sector);
  const signals = sectorSignals(summary, paused, t, money);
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
      {...(signals.length > 0 && {
        value: (
          <span className="sectors__summary">
            {signals.map((signal) => (
              <span key={signal.key} className="sectors__signal" data-tone={signal.tone}>
                {signal.text}
              </span>
            ))}
          </span>
        ),
      })}
      link={<AppLink route="sector" params={{ workspaceId, sectorId: sector.id }} />}
    />
  );
}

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

export function SectorState({ sector }: { sector: Sector }) {
  const t = useMessages("sectors");
  if (isArchived(sector)) return <StatusBadge status="done" label={t("state.archived")} />;
  return isPaused(sector) ? (
    <StatusBadge status="paused" label={t("state.paused")} />
  ) : (
    <StatusBadge status="running" label={t("state.running")} />
  );
}
