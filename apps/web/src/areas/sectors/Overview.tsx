// A sector's overview: the kill switch that stops everything it runs, the month's spend against its cap,
// how much of its work its knowledge settled alone, then its settings.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { CoverageWindow, Sector } from "@vanr/contract";
import {
  Button,
  Callout,
  CoverageBar,
  Dialog,
  DialogContent,
  Field,
  KillSwitchToggle,
  Surface,
  Tabs,
  TabsList,
  TabsTrigger,
  Textarea,
} from "@vanr/ui";
import { type FormEvent, useState } from "react";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { type SectorTabProps, sectorChanged, useMoney } from "./access.ts";
import { SectorSettings } from "./Settings.tsx";
import { isArchived, isPaused, REASON_MAX } from "./shared.ts";

export function Overview(props: SectorTabProps) {
  return (
    <div className="sector-overview">
      <KillSwitch {...props} />
      {props.access.seesSpend && <Budget {...props} />}
      <Coverage {...props} />
      <SectorSettings {...props} />
    </div>
  );
}

function KillSwitch({ workspaceId, sector, access }: SectorTabProps) {
  const t = useMessages("sectors");
  const describe = useErrorMessage("sectors");
  const when = useRelativeTime();
  const [pausing, setPausing] = useState(false);
  const resume = useApiMutation("resumeSector", {
    invalidates: () => sectorChanged(workspaceId, sector.id),
  });
  const paused = isPaused(sector);
  const busy = resume.isPending;
  return (
    <Surface as="section" variant="panel" className="sector-block" aria-label={t("killSwitch.title")}>
      <h2 className="sector-block__title">{t("killSwitch.title")}</h2>
      <p className="sector-block__intro">{t("killSwitch.intro")}</p>
      <KillSwitchToggle
        label={t("killSwitch.label", { name: sector.name })}
        paused={paused}
        disabled={!access.manage || isArchived(sector) || busy}
        stateLabels={{ running: t("state.running"), paused: t("state.paused") }}
        onPausedChange={(next) => {
          if (next) setPausing(true);
          else resume.mutate({ workspaceId, sectorId: sector.id });
        }}
      />
      {paused && sector.pausedAt !== null && (
        <p className="sector-block__note">
          {sector.pausedReason === null
            ? t("killSwitch.pausedAt", { when: when(sector.pausedAt) })
            : t("killSwitch.pausedFor", { when: when(sector.pausedAt), reason: sector.pausedReason })}
        </p>
      )}
      {!access.manage && <p className="sector-block__note">{t("killSwitch.readOnly")}</p>}
      {resume.isError && <Callout tone="danger">{describe(resume.error)}</Callout>}
      {pausing && <PauseDialog workspaceId={workspaceId} sector={sector} onClose={() => setPausing(false)} />}
    </Surface>
  );
}

function PauseDialog({
  workspaceId,
  sector,
  onClose,
}: {
  workspaceId: string;
  sector: Sector;
  onClose: () => void;
}) {
  const t = useMessages("sectors");
  const common = useMessages("common");
  const describe = useErrorMessage("sectors");
  const [reason, setReason] = useState("");
  const pause = useApiMutation("pauseSector", {
    invalidates: () => sectorChanged(workspaceId, sector.id),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (pause.isPending) return;
    const text = reason.trim();
    pause.mutate(
      { workspaceId, sectorId: sector.id, body: { reason: text === "" ? null : text } },
      { onSuccess: onClose },
    );
  };
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        size="sm"
        title={t("pause.title", { name: sector.name })}
        description={t("pause.intro")}
        closeLabel={common("action.close")}
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>
              {common("action.cancel")}
            </Button>
            <Button variant="danger" type="submit" form="sector-pause" loading={pause.isPending}>
              {t("pause.submit")}
            </Button>
          </>
        }
      >
        <form id="sector-pause" className="sector-form" onSubmit={submit}>
          <Field label={t("pause.reason")} hint={t("pause.reason.hint")}>
            <Textarea
              value={reason}
              maxLength={REASON_MAX}
              rows={3}
              onChange={(event) => setReason(event.target.value)}
            />
          </Field>
          {pause.isError && <Callout tone="danger">{describe(pause.error)}</Callout>}
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Budget({ workspaceId, sector }: SectorTabProps) {
  const t = useMessages("sectors");
  const describe = useErrorMessage("sectors");
  const money = useMoney();
  const budget = useApiQuery("getSectorBudget", { workspaceId, sectorId: sector.id });
  const data = budget.data;
  return (
    <Surface as="section" variant="panel" className="sector-block" aria-label={t("budget.title")}>
      <h2 className="sector-block__title">{t("budget.title")}</h2>
      {data === undefined ? (
        budget.isError ? (
          <p className="sector-block__note">{describe(budget.error)}</p>
        ) : (
          <p className="sector-block__note">{t("budget.loading")}</p>
        )
      ) : data.limitUsd === null ? (
        <>
          <p className="sector-budget__figure">{t("budget.noCap")}</p>
          <p className="sector-block__note">{t("budget.spentOnly", { spent: money(data.spentUsd) })}</p>
        </>
      ) : (
        <>
          <p className="sector-budget__figure">
            {t("budget.spentOf", { spent: money(data.spentUsd), limit: money(data.limitUsd) })}
          </p>
          <meter
            className="sector-budget__meter"
            aria-label={t("budget.meter")}
            min={0}
            max={Math.max(data.limitUsd, 0.01)}
            value={data.spentUsd + data.reservedUsd}
          />
          <p className="sector-block__note">
            {t("budget.remaining", { remaining: money(data.remainingUsd ?? 0) })}
            {data.reservedUsd > 0 && ` ${t("budget.reserved", { reserved: money(data.reservedUsd) })}`}
          </p>
        </>
      )}
    </Surface>
  );
}

const WINDOWS: readonly CoverageWindow[] = ["7d", "30d"];

function Coverage({ workspaceId, sector }: SectorTabProps) {
  const t = useMessages("sectors");
  const describe = useErrorMessage("sectors");
  const [span, setSpan] = useState<CoverageWindow>("7d");
  const coverage = useApiQuery("getDecisionCoverage", {
    workspaceId,
    query: { window: span, sectorId: sector.id },
  });
  const data = coverage.data;
  return (
    <Surface as="section" variant="panel" className="sector-block" aria-label={t("coverage.title")}>
      <div className="sector-block__row">
        <h2 className="sector-block__title">{t("coverage.title")}</h2>
        <Tabs value={span} onValueChange={(value) => setSpan(WINDOWS.find((each) => each === value) ?? "7d")}>
          <TabsList aria-label={t("coverage.window")}>
            {WINDOWS.map((each) => (
              <TabsTrigger key={each} value={each}>
                {t(`coverage.window.${each}`)}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>
      <p className="sector-block__intro">{t("coverage.intro")}</p>
      {data === undefined ? (
        <p className="sector-block__note">
          {coverage.isError ? describe(coverage.error) : t("coverage.loading")}
        </p>
      ) : data.total === 0 ? (
        <p className="sector-block__note">{t("coverage.empty")}</p>
      ) : (
        <>
          <CoverageBar
            label={t(`coverage.label.${span}`)}
            counts={{ auto: data.automatic, blocked: data.blocked, gap: data.gaps }}
            legend={{ auto: t("coverage.auto"), blocked: t("coverage.blocked"), gap: t("coverage.gap") }}
          />
          <p className="sector-block__note">{t("coverage.total", { count: data.total })}</p>
        </>
      )}
    </Surface>
  );
}
