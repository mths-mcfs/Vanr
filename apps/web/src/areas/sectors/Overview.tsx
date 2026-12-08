// A sector's overview: the kill switch that stops everything it runs, the month's spend against its cap,
// how much of its work its knowledge settled alone, then its settings. An archived sector runs nothing for
// good: its switch says so and does not move.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { CoverageWindow, Sector } from "@vanr/contract";
import {
  Button,
  Callout,
  ConfirmDialog,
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
import { type FormEvent, useRef, useState } from "react";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { isForbidden, type SectorTabProps, sectorChanged, useMoney } from "./access.ts";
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
  const common = useMessages("common");
  const describe = useErrorMessage("sectors");
  const when = useRelativeTime();
  const [asking, setAsking] = useState<"pause" | "resume" | null>(null);
  // The dialogs open from the switch, which is where the focus goes back when they close.
  const toggle = useRef<HTMLButtonElement>(null);
  const refocus = () => toggle.current?.focus();
  const resume = useApiMutation("resumeSector", {
    invalidates: () => sectorChanged(workspaceId, sector.id),
  });
  const archived = isArchived(sector);
  const paused = isPaused(sector);
  const doResume = () => {
    if (resume.isPending) return;
    resume.mutate({ workspaceId, sectorId: sector.id }, { onSettled: () => setAsking(null) });
  };
  return (
    <Surface as="section" variant="panel" className="sector-block" aria-label={t("killSwitch.title")}>
      <h2 className="sector-block__title">{t("killSwitch.title")}</h2>
      <p className="sector-block__intro">{t("killSwitch.intro")}</p>
      <KillSwitchToggle
        ref={toggle}
        label={t("killSwitch.label", { name: sector.name })}
        paused={paused || archived}
        disabled={!access.manage || archived || resume.isPending}
        stateLabels={{
          running: t("state.running"),
          paused: archived ? t("state.archived") : t("state.paused"),
        }}
        onPausedChange={(next) => {
          resume.reset();
          setAsking(next ? "pause" : "resume");
        }}
      />
      {archived ? (
        <p className="sector-block__note">{t("killSwitch.archived")}</p>
      ) : (
        paused &&
        sector.pausedAt !== null && (
          <p className="sector-block__note">
            {sector.pausedReason === null
              ? t("killSwitch.pausedAt", { when: when(sector.pausedAt) })
              : t("killSwitch.pausedFor", { when: when(sector.pausedAt), reason: sector.pausedReason })}
          </p>
        )
      )}
      {!archived && access.known && !access.manage && (
        <p className="sector-block__note">{t("killSwitch.readOnly")}</p>
      )}
      {!archived && !access.known && access.error !== null && (
        <Callout
          tone="danger"
          actions={
            <Button size="sm" onClick={access.retry}>
              {common("action.retry")}
            </Button>
          }
        >
          {describe(access.error)}
        </Callout>
      )}
      {resume.isError && <Callout tone="danger">{describe(resume.error)}</Callout>}
      {asking === "pause" && (
        <PauseDialog
          workspaceId={workspaceId}
          sector={sector}
          onClose={() => setAsking(null)}
          returnFocus={refocus}
        />
      )}
      <ConfirmDialog
        open={asking === "resume"}
        onOpenChange={(open) => !open && setAsking(null)}
        title={t("resume.title", { name: sector.name })}
        description={t("resume.body")}
        confirmLabel={t("resume.submit")}
        cancelLabel={common("action.cancel")}
        confirming={resume.isPending}
        returnFocus={refocus}
        onConfirm={doResume}
      />
    </Surface>
  );
}

function PauseDialog({
  workspaceId,
  sector,
  onClose,
  returnFocus,
}: {
  workspaceId: string;
  sector: Sector;
  onClose: () => void;
  returnFocus: () => void;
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
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          returnFocus();
        }}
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
            value={data.spentUsd}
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

function Coverage({ workspaceId, sector, access }: SectorTabProps) {
  const t = useMessages("sectors");
  const common = useMessages("common");
  const describe = useErrorMessage("sectors");
  const [span, setSpan] = useState<CoverageWindow>("7d");
  // The server shows a sector's numbers to its members and to whoever sees the workspace's usage.
  const allowed = access.member || access.seesSpend;
  const coverage = useApiQuery(
    "getDecisionCoverage",
    { workspaceId, query: { window: span, sectorId: sector.id } },
    { enabled: allowed },
  );
  const data = coverage.data;
  const refused = (access.known && !allowed) || isForbidden(coverage.error);
  const membershipFailed = !allowed && !refused && access.error !== null;
  return (
    <Surface as="section" variant="panel" className="sector-block" aria-label={t("coverage.title")}>
      <div className="sector-block__row">
        <h2 className="sector-block__title">{t("coverage.title")}</h2>
        {!refused && (
          <Tabs
            value={span}
            onValueChange={(value) => setSpan(WINDOWS.find((each) => each === value) ?? "7d")}
          >
            <TabsList aria-label={t("coverage.window")}>
              {WINDOWS.map((each) => (
                <TabsTrigger key={each} value={each}>
                  {t(`coverage.window.${each}`)}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        )}
      </div>
      <p className="sector-block__intro">{t("coverage.intro")}</p>
      {refused ? (
        <p className="sector-block__note">{t("coverage.forbidden")}</p>
      ) : membershipFailed ? (
        <Callout
          tone="danger"
          actions={
            <Button size="sm" onClick={access.retry}>
              {common("action.retry")}
            </Button>
          }
        >
          {describe(access.error)}
        </Callout>
      ) : data === undefined ? (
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
