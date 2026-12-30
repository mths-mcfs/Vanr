import { useApiQuery } from "@vanr/client/react";
import type * as T from "@vanr/contract";
import {
  Button,
  EmptyState,
  Group,
  Icon,
  Menu,
  MenuContent,
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
  Row,
  Skeleton,
} from "@vanr/ui";
import { Activity, Clock, ListFilter, RefreshCw } from "lucide-react";
import { useMemo, useState } from "react";
import { ScreenError } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { PlatformIcon } from "./PlatformIcon.tsx";

const ALL = "all";
const WINDOW_OPTIONS = [6, 24, 72, 168] as const;

type Tone = "ok" | "warning" | "danger" | "decision" | "muted";

function emptyTurns(): T.DeskHealthTurnCounts {
  return { pending: 0, running: 0, waitingProvider: 0, waitingConfig: 0, done: 0, escalated: 0, canceled: 0 };
}

function emptyDeliveries(): T.DeskHealthDeliveryCounts {
  return { sent: 0, delivered: 0, read: 0, failed: 0, ambiguous: 0 };
}

function emptyQuality(): T.DeskHealthQualityCounts {
  return {
    repeatedQuestionDetected: 0,
    repeatedQuestionResolved: 0,
    noReply: 0,
    consultTeam: 0,
    intentsRejected: 0,
    intentsFailed: 0,
    pendingEffectApprovals: 0,
    driftedCatalogBridges: 0,
  };
}

function mergeMetrics(sectors: readonly T.DeskHealthSectorSummary[], bridgeFilter: string) {
  const turns = emptyTurns();
  const deliveries = emptyDeliveries();
  const quality = emptyQuality();
  const credByKey = new Map<string, T.DeskHealthCredentialSummary>();
  const filteredSectors: T.DeskHealthSectorSummary[] = [];

  for (const sector of sectors) {
    const bridges =
      bridgeFilter === ALL ? sector.bridges : sector.bridges.filter((b) => b.bridgeId === bridgeFilter);
    if (bridgeFilter !== ALL && bridges.length === 0) continue;

    const sTurns = emptyTurns();
    const sDeliveries = emptyDeliveries();
    const sQuality = emptyQuality();
    for (const b of bridges) {
      sTurns.pending += b.turns.pending;
      sTurns.running += b.turns.running;
      sTurns.waitingProvider += b.turns.waitingProvider;
      sTurns.waitingConfig += b.turns.waitingConfig;
      sTurns.done += b.turns.done;
      sTurns.escalated += b.turns.escalated;
      sTurns.canceled += b.turns.canceled;
      sDeliveries.sent += b.deliveries.sent;
      sDeliveries.delivered += b.deliveries.delivered;
      sDeliveries.read += b.deliveries.read;
      sDeliveries.failed += b.deliveries.failed;
      sDeliveries.ambiguous += b.deliveries.ambiguous;
      sQuality.repeatedQuestionDetected += b.quality.repeatedQuestionDetected;
      sQuality.repeatedQuestionResolved += b.quality.repeatedQuestionResolved;
      sQuality.noReply += b.quality.noReply;
      sQuality.consultTeam += b.quality.consultTeam;
      sQuality.intentsRejected += b.quality.intentsRejected;
      sQuality.intentsFailed += b.quality.intentsFailed;
      sQuality.pendingEffectApprovals += b.quality.pendingEffectApprovals;
      sQuality.driftedCatalogBridges += b.quality.driftedCatalogBridges;
    }

    turns.pending += sTurns.pending;
    turns.running += sTurns.running;
    turns.waitingProvider += sTurns.waitingProvider;
    turns.waitingConfig += sTurns.waitingConfig;
    turns.done += sTurns.done;
    turns.escalated += sTurns.escalated;
    turns.canceled += sTurns.canceled;
    deliveries.sent += sDeliveries.sent;
    deliveries.delivered += sDeliveries.delivered;
    deliveries.read += sDeliveries.read;
    deliveries.failed += sDeliveries.failed;
    deliveries.ambiguous += sDeliveries.ambiguous;
    quality.repeatedQuestionDetected += sQuality.repeatedQuestionDetected;
    quality.repeatedQuestionResolved += sQuality.repeatedQuestionResolved;
    quality.noReply += sQuality.noReply;
    quality.consultTeam += sQuality.consultTeam;
    quality.intentsRejected += sQuality.intentsRejected;
    quality.intentsFailed += sQuality.intentsFailed;
    quality.pendingEffectApprovals += sQuality.pendingEffectApprovals;
    quality.driftedCatalogBridges += sQuality.driftedCatalogBridges;

    for (const c of sector.credentials) credByKey.set(c.credentialKey, c);
    filteredSectors.push({
      ...sector,
      bridgeCount: bridges.length,
      bridges,
      turns: sTurns,
      deliveries: sDeliveries,
      quality: sQuality,
    });
  }

  const credentials = [...credByKey.values()].sort((a, b) => a.label.localeCompare(b.label));
  return {
    sectors: filteredSectors,
    credentials,
    openIncidents: credentials.filter((c) => c.state !== "healthy").length,
    turns,
    deliveries,
    quality,
  };
}

function StatusChip({ tone, children }: { tone: Tone; children: string }) {
  return (
    <span className="desk-health__chip" data-tone={tone}>
      {children}
    </span>
  );
}

function SummaryCard({
  label,
  value,
  tone,
  detail,
}: {
  label: string;
  value: number;
  tone: Tone;
  detail?: string;
}) {
  return (
    <li className="desk-health__card" data-tone={tone}>
      <span className="desk-health__card-label">{label}</span>
      <span className="desk-health__card-value">{value}</span>
      {detail && <span className="desk-health__card-detail">{detail}</span>}
    </li>
  );
}

export function DeskHealthPanel({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("desk");
  const [windowHours, setWindowHours] = useState<number>(24);
  const [sectorFilter, setSectorFilter] = useState<string>(ALL);
  const [bridgeFilter, setBridgeFilter] = useState<string>(ALL);

  const health = useApiQuery("getDeskHealth", {
    workspaceId,
    query: { windowHours },
  });

  const sectorOptions = useMemo(
    () =>
      (health.data?.sectors ?? []).map((s) => ({
        key: s.sectorId ?? "__unbound__",
        label: s.sectorId === null ? t("sector.none") : s.sectorName,
      })),
    [health.data?.sectors, t],
  );

  const bridgeOptions = useMemo(() => {
    const sectors = health.data?.sectors ?? [];
    const matching =
      sectorFilter === ALL ? sectors : sectors.filter((s) => (s.sectorId ?? "__unbound__") === sectorFilter);
    return matching.flatMap((s) => s.bridges.map((b) => ({ id: b.bridgeId, label: b.label })));
  }, [health.data?.sectors, sectorFilter]);

  const effectiveBridge = bridgeOptions.some((b) => b.id === bridgeFilter) ? bridgeFilter : ALL;

  const view = useMemo(() => {
    const data = health.data;
    if (!data) return null;
    if (sectorFilter === ALL && effectiveBridge === ALL) {
      return {
        sectors: data.sectors,
        credentials: data.credentials,
        openIncidents: data.openIncidents,
        turns: data.turns,
        deliveries: data.deliveries,
        quality: data.quality,
      };
    }
    const scopedSectors =
      sectorFilter === ALL
        ? data.sectors
        : data.sectors.filter((s) => (s.sectorId ?? "__unbound__") === sectorFilter);
    return mergeMetrics(scopedSectors, effectiveBridge);
  }, [health.data, sectorFilter, effectiveBridge]);

  const stuckTurns = view ? view.turns.pending + view.turns.waitingProvider + view.turns.waitingConfig : 0;
  const deliveryIssues = view ? view.deliveries.failed + view.deliveries.ambiguous : 0;
  const selectedSectorLabel = sectorOptions.find((s) => s.key === sectorFilter)?.label;
  const selectedBridgeLabel = bridgeOptions.find((b) => b.id === effectiveBridge)?.label;

  return (
    <section className="desk-health" aria-label={t("health.title")}>
      <div className="desk-health__head">
        <div className="desk-health__heading">
          <h2 className="desk-health__title">
            <Icon icon={Activity} size="sm" />
            {t("health.title")}
          </h2>
          <p className="desk-health__lead">{t("health.subtitle")}</p>
        </div>
        <div className="desk-health__controls">
          <Menu>
            <MenuTrigger asChild>
              <Button variant="quiet" size="sm" icon={<Icon icon={Clock} size="sm" />}>
                {t("health.windowHours", { hours: windowHours })}
              </Button>
            </MenuTrigger>
            <MenuContent align="end">
              <MenuLabel>{t("health.windowLabel")}</MenuLabel>
              <MenuRadioGroup value={String(windowHours)} onValueChange={(v) => setWindowHours(Number(v))}>
                {WINDOW_OPTIONS.map((hours) => (
                  <MenuRadioItem key={hours} value={String(hours)}>
                    {t("health.windowHours", { hours })}
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuContent>
          </Menu>

          {sectorOptions.length > 0 && (
            <Menu>
              <MenuTrigger asChild>
                <Button variant="quiet" size="sm" icon={<Icon icon={ListFilter} size="sm" />}>
                  {selectedSectorLabel ?? t("health.allSectors")}
                </Button>
              </MenuTrigger>
              <MenuContent align="end">
                <MenuLabel>{t("health.sectorLabel")}</MenuLabel>
                <MenuRadioGroup
                  value={sectorFilter}
                  onValueChange={(v) => {
                    setSectorFilter(v);
                    setBridgeFilter(ALL);
                  }}
                >
                  <MenuRadioItem value={ALL}>{t("health.allSectors")}</MenuRadioItem>
                  {sectorOptions.map((s) => (
                    <MenuRadioItem key={s.key} value={s.key}>
                      {s.label}
                    </MenuRadioItem>
                  ))}
                </MenuRadioGroup>
              </MenuContent>
            </Menu>
          )}

          {bridgeOptions.length > 0 && (
            <Menu>
              <MenuTrigger asChild>
                <Button variant="quiet" size="sm" icon={<Icon icon={ListFilter} size="sm" />}>
                  {selectedBridgeLabel ?? t("queue.allBridges")}
                </Button>
              </MenuTrigger>
              <MenuContent align="end">
                <MenuLabel>{t("queue.bridge")}</MenuLabel>
                <MenuRadioGroup value={effectiveBridge} onValueChange={setBridgeFilter}>
                  <MenuRadioItem value={ALL}>{t("queue.allBridges")}</MenuRadioItem>
                  {bridgeOptions.map((b) => (
                    <MenuRadioItem key={b.id} value={b.id}>
                      {b.label}
                    </MenuRadioItem>
                  ))}
                </MenuRadioGroup>
              </MenuContent>
            </Menu>
          )}

          <Button
            variant="quiet"
            size="sm"
            loading={health.isFetching}
            icon={<Icon icon={RefreshCw} size="sm" />}
            onClick={() => void health.refetch()}
          >
            {t("health.refresh")}
          </Button>
        </div>
      </div>

      {health.isPending ? (
        <div className="desk-queue__loading" aria-busy="true">
          <Skeleton shape="block" />
        </div>
      ) : health.isError ? (
        <ScreenError
          title={t("health.failed")}
          error={health.error}
          onRetry={() => void health.refetch()}
          namespace="desk"
        />
      ) : !view || (view.sectors.length === 0 && view.credentials.length === 0) ? (
        <EmptyState title={t("health.empty")} />
      ) : (
        <div className="desk-health__body">
          <ul className="desk-health__cards" aria-label={t("health.summaryLabel")}>
            <SummaryCard
              label={t("health.card.incidents")}
              value={view.openIncidents}
              tone={view.openIncidents > 0 ? "danger" : "ok"}
            />
            <SummaryCard
              label={t("health.card.waiting")}
              value={stuckTurns}
              tone={stuckTurns > 0 ? "warning" : "ok"}
              detail={t("health.card.escalatedDetail", { count: view.turns.escalated })}
            />
            <SummaryCard
              label={t("health.card.deliveryIssues")}
              value={deliveryIssues}
              tone={deliveryIssues > 0 ? "danger" : "ok"}
              detail={t("health.card.deliverySplit", {
                failed: view.deliveries.failed,
                ambiguous: view.deliveries.ambiguous,
              })}
            />
            <SummaryCard
              label={t("health.card.drift")}
              value={view.quality.driftedCatalogBridges}
              tone={view.quality.driftedCatalogBridges > 0 ? "warning" : "ok"}
            />
            <SummaryCard
              label={t("health.card.approvals")}
              value={view.quality.pendingEffectApprovals}
              tone={view.quality.pendingEffectApprovals > 0 ? "decision" : "ok"}
            />
          </ul>

          <Group list label={t("health.credentials.title")}>
            {view.credentials.length === 0 ? (
              <Row title={t("health.credentials.empty")} valueTone="muted" />
            ) : (
              view.credentials.map((cred) => {
                const detail = [
                  cred.lastErrorCode
                    ? cred.lastErrorStatus
                      ? `${cred.lastErrorCode} (${cred.lastErrorStatus})`
                      : cred.lastErrorCode
                    : null,
                  cred.consecutiveFailures > 0
                    ? t("health.credentials.failures", { count: cred.consecutiveFailures })
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ");
                return (
                  <Row
                    key={cred.credentialKey}
                    title={cred.label}
                    {...(detail ? { detail } : {})}
                    value={
                      <StatusChip
                        tone={
                          cred.state === "healthy" ? "ok" : cred.state === "half_open" ? "warning" : "danger"
                        }
                      >
                        {t(`health.credentials.state.${cred.state}`)}
                      </StatusChip>
                    }
                  />
                );
              })
            )}
          </Group>

          <Group list label={t("health.turns.title")}>
            <Row
              title={t("health.turns.pending")}
              value={view.turns.pending}
              valueTone={view.turns.pending > 0 ? "decision" : "muted"}
            />
            <Row title={t("health.turns.running")} value={view.turns.running} valueTone="muted" />
            <Row
              title={t("health.turns.waitingProvider")}
              value={view.turns.waitingProvider}
              valueTone={view.turns.waitingProvider > 0 ? "decision" : "muted"}
            />
            <Row
              title={t("health.turns.waitingConfig")}
              value={view.turns.waitingConfig}
              valueTone={view.turns.waitingConfig > 0 ? "decision" : "muted"}
            />
            <Row title={t("health.turns.done")} value={view.turns.done} valueTone="muted" />
            <Row
              title={t("health.turns.escalated")}
              value={view.turns.escalated}
              valueTone={view.turns.escalated > 0 ? "decision" : "muted"}
            />
          </Group>

          <Group list label={t("health.deliveries.title")}>
            <Row
              title={t("health.deliveries.ok")}
              value={view.deliveries.sent + view.deliveries.delivered + view.deliveries.read}
              detail={t("health.deliveries.okDetail", {
                sent: view.deliveries.sent,
                delivered: view.deliveries.delivered,
                read: view.deliveries.read,
              })}
              valueTone="muted"
            />
            <Row
              title={t("health.deliveries.failed")}
              value={view.deliveries.failed}
              valueTone={view.deliveries.failed > 0 ? "decision" : "muted"}
            />
            <Row
              title={t("health.deliveries.ambiguous")}
              value={view.deliveries.ambiguous}
              valueTone={view.deliveries.ambiguous > 0 ? "decision" : "muted"}
            />
          </Group>

          <Group list label={t("health.quality.title")}>
            <Row
              title={t("health.quality.repeatedQuestion")}
              value={`${view.quality.repeatedQuestionResolved}/${view.quality.repeatedQuestionDetected}`}
              detail={t("health.quality.repeatedQuestionDetail", {
                detected: view.quality.repeatedQuestionDetected,
                resolved: view.quality.repeatedQuestionResolved,
              })}
              valueTone="muted"
            />
            <Row title={t("health.quality.noReply")} value={view.quality.noReply} valueTone="muted" />
            <Row title={t("health.quality.consultTeam")} value={view.quality.consultTeam} valueTone="muted" />
            <Row
              title={t("health.quality.intents")}
              value={view.quality.intentsRejected + view.quality.intentsFailed}
              detail={t("health.quality.intentsDetail", {
                rejected: view.quality.intentsRejected,
                failed: view.quality.intentsFailed,
              })}
              valueTone={view.quality.intentsRejected + view.quality.intentsFailed > 0 ? "decision" : "muted"}
            />
            <Row
              title={t("health.quality.pendingApprovals")}
              value={view.quality.pendingEffectApprovals}
              valueTone={view.quality.pendingEffectApprovals > 0 ? "decision" : "muted"}
            />
            <Row
              title={t("health.quality.driftedBridges")}
              value={view.quality.driftedCatalogBridges}
              valueTone={view.quality.driftedCatalogBridges > 0 ? "decision" : "muted"}
            />
          </Group>

          <div className="desk-health__sectors">
            {view.sectors.map((sector) => {
              const title = sector.sectorId === null ? t("sector.none") : sector.sectorName;
              const sectorTitle =
                sector.openIncidents > 0
                  ? `${title} · ${t("health.sector.incidents", { count: sector.openIncidents })}`
                  : title;
              return (
                <Group key={sector.sectorId ?? "__unbound__"} list label={sectorTitle}>
                  {sector.bridges.length === 0 ? (
                    <Row title={t("health.sector.noBridges")} valueTone="muted" />
                  ) : (
                    sector.bridges.map((bridge) => {
                      const bWaiting =
                        bridge.turns.pending + bridge.turns.waitingProvider + bridge.turns.waitingConfig;
                      const bDeliveryBad = bridge.deliveries.failed + bridge.deliveries.ambiguous;
                      const detail = [
                        t(`provider.${bridge.provider}`),
                        bWaiting > 0 ? t("health.bridge.waiting", { count: bWaiting }) : null,
                        bDeliveryBad > 0
                          ? t("health.bridge.failedDeliveries", { count: bDeliveryBad })
                          : null,
                        bridge.quality.pendingEffectApprovals > 0
                          ? t("health.bridge.approvals", { count: bridge.quality.pendingEffectApprovals })
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" · ");
                      return (
                        <Row
                          key={bridge.bridgeId}
                          leading={
                            <span className="desk-channel">
                              <PlatformIcon platform={bridge.platform} />
                            </span>
                          }
                          title={bridge.label}
                          detail={detail}
                          value={
                            <span className="desk-health__chips">
                              {!bridge.enabled && (
                                <StatusChip tone="muted">{t("bridges.state.paused")}</StatusChip>
                              )}
                              {bridge.enabled && bridge.sectorId === null && (
                                <StatusChip tone="muted">{t("sector.none")}</StatusChip>
                              )}
                              {bridge.enabled && bridge.sectorId !== null && !bridge.autoReplyEnabled && (
                                <StatusChip tone="muted">{t("health.bridge.manual")}</StatusChip>
                              )}
                              {sector.openIncidents > 0 && (
                                <StatusChip tone="danger">{t("health.bridge.incidentAlert")}</StatusChip>
                              )}
                              {bridge.viewFilterDrifted && (
                                <StatusChip tone="warning">
                                  {t("health.bridge.drift", { count: bridge.driftedViewIds.length })}
                                </StatusChip>
                              )}
                              {bDeliveryBad > 0 && (
                                <StatusChip tone="danger">{t("health.bridge.deliveryAlert")}</StatusChip>
                              )}
                              {bridge.enabled &&
                                bridge.sectorId !== null &&
                                bridge.autoReplyEnabled &&
                                sector.openIncidents === 0 &&
                                !bridge.viewFilterDrifted &&
                                bDeliveryBad === 0 &&
                                bWaiting === 0 && <StatusChip tone="ok">{t("health.bridge.ok")}</StatusChip>}
                            </span>
                          }
                        />
                      );
                    })
                  )}
                </Group>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
