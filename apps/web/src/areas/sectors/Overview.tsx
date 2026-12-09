// The sector itself, the first group of its page: its tile, name and what it does, with the kill switch that
// stops everything it runs; then this month's budget, its people and its exception chat, each opening its
// detail. An archived sector runs nothing for good: its switch says so and does not move. The budget's
// detail is a sub-view of its own.
import type { UseQueryResult } from "@tanstack/react-query";
import type { ApiError } from "@vanr/client";
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Sector, SectorBudgetStatus } from "@vanr/contract";
import {
  Avatar,
  Button,
  Callout,
  ConfirmDialog,
  Dialog,
  DialogContent,
  Field,
  Group,
  IdentityRow,
  Meter,
  Row,
  Switch,
  Textarea,
} from "@vanr/ui";
import { type FormEvent, useCallback, useRef, useState } from "react";
import { useErrorMessage } from "../../app/screens.tsx";
import { useLocale, useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { isForbidden, type SectorTabProps, sectorChanged } from "./access.ts";
import { ChatRow } from "./ChatTab.tsx";
import { isArchived, isPaused, REASON_MAX } from "./shared.ts";
import { SectorLink, SectorTile, TabState } from "./TabState.tsx";

/** How many faces the people row shows before it says how many more there are. */
const FACES = 3;

export function SectorIdentity(props: SectorTabProps) {
  const { workspaceId, sector, access } = props;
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
  const caption = archived ? t("state.archived") : paused ? t("switch.paused") : t("switch.running");

  return (
    <>
      <Group>
        <IdentityRow
          tile={<SectorTile id={sector.id} />}
          name={sector.name}
          nameAs="h1"
          {...(sector.description !== "" && { description: sector.description })}
          trailing={
            <Switch
              ref={toggle}
              label={caption}
              labelPosition="start"
              checked={!paused && !archived}
              disabled={!access.manage || archived || resume.isPending}
              onCheckedChange={(running) => {
                resume.reset();
                setAsking(running ? "resume" : "pause");
              }}
            />
          }
        />
        {archived ? (
          <Row kind="property" title={t("sector.archived")} />
        ) : (
          paused &&
          sector.pausedAt !== null && (
            <Row
              kind="property"
              title={t("switch.paused")}
              {...(sector.pausedReason !== null && { detail: sector.pausedReason })}
              value={when(sector.pausedAt)}
            />
          )
        )}
        {access.seesSpend && <BudgetRow {...props} />}
        <PeopleRow {...props} />
        <ChatRow {...props} />
      </Group>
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
    </>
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

/** Dollars in the interface language: whole amounts without cents, as a person writes them. */
function useDollars(): (usd: number) => string {
  const { locale } = useLocale();
  return useCallback(
    (usd: number) => {
      const cents = Number.isInteger(usd) ? 0 : 2;
      return new Intl.NumberFormat(locale, {
        style: "currency",
        currency: "USD",
        minimumFractionDigits: cents,
        maximumFractionDigits: cents,
      }).format(usd);
    },
    [locale],
  );
}

/** The budget's month by name ("December"), from its period ("2026-12"). */
function useMonth(): (period: string) => string | undefined {
  const { locale } = useLocale();
  return useCallback(
    (period: string) => {
      const [year, month] = period.split("-").map(Number);
      if (year === undefined || month === undefined || Number.isNaN(year) || Number.isNaN(month))
        return undefined;
      return new Intl.DateTimeFormat(locale, { month: "long", timeZone: "UTC" }).format(
        new Date(Date.UTC(year, month - 1, 1)),
      );
    },
    [locale],
  );
}

function useBudgetTitle(): (budget: SectorBudgetStatus | undefined) => string {
  const t = useMessages("sectors");
  const monthOf = useMonth();
  return (budget) => {
    const month = budget === undefined ? undefined : monthOf(budget.period);
    return month === undefined ? t("budget.title") : t("budget.month", { month });
  };
}

/** The spend against the cap, with the bar when there is one. */
function BudgetFigure({ budget, label }: { budget: SectorBudgetStatus; label: string }) {
  const t = useMessages("sectors");
  const money = useDollars();
  if (budget.limitUsd === null)
    return (
      <>
        {money(budget.spentUsd)} <small>{t("budget.noCap")}</small>
      </>
    );
  return (
    <>
      <Meter
        value={budget.spentUsd}
        max={Math.max(budget.limitUsd, 0.01)}
        label={label}
        valueText={t("budget.spentOf", { spent: money(budget.spentUsd), limit: money(budget.limitUsd) })}
      />
      {money(budget.spentUsd)} <small>{t("budget.of", { limit: money(budget.limitUsd) })}</small>
    </>
  );
}

function BudgetRow({ workspaceId, sector }: SectorTabProps) {
  const t = useMessages("sectors");
  const title = useBudgetTitle();
  const budget = useApiQuery("getSectorBudget", { workspaceId, sectorId: sector.id });
  const data = budget.data;
  return (
    <Row
      kind="property"
      title={title(data)}
      link={<SectorLink workspaceId={workspaceId} sectorId={sector.id} view="budget" />}
      valueTone={data === undefined ? "muted" : "strong"}
      {...(data !== undefined
        ? { value: <BudgetFigure budget={data} label={title(data)} /> }
        : budget.isError && { value: t("budget.failed") })}
    />
  );
}

function PeopleRow({ workspaceId, sector }: SectorTabProps) {
  const t = useMessages("sectors");
  const members = useApiQuery("listSectorMembers", { workspaceId, sectorId: sector.id });
  const people = useApiQuery("listMembers", { workspaceId });
  // Who is in the sector is its members' and the workspace admins' to see: anyone else gets no row.
  if (isForbidden(members.error)) return null;
  const nameOf = (userId: string) => people.data?.find((person) => person.userId === userId)?.name ?? "";
  const list = members.data;
  const faces = list?.slice(0, FACES) ?? [];
  const more = (list?.length ?? 0) - faces.length;
  return (
    <Row
      kind="property"
      title={t("people.title")}
      link={<SectorLink workspaceId={workspaceId} sectorId={sector.id} view="people" />}
      {...(list !== undefined && {
        value:
          list.length === 0 ? (
            t("people.none")
          ) : (
            <span
              className="sector-faces"
              role="img"
              aria-label={list.map((m) => nameOf(m.userId)).join(", ")}
            >
              {faces.map((member) => (
                <Avatar key={member.userId} name={nameOf(member.userId)} size="sm" />
              ))}
              {more > 0 && <small>{t("people.more", { count: more })}</small>}
            </span>
          ),
      })}
    />
  );
}

/** This month's budget in full: the spend, what work in progress holds, what is left and the cap. */
export function BudgetView({ workspaceId, sector }: SectorTabProps) {
  const t = useMessages("sectors");
  const title = useBudgetTitle();
  const money = useDollars();
  const budget: UseQueryResult<SectorBudgetStatus, ApiError> = useApiQuery("getSectorBudget", {
    workspaceId,
    sectorId: sector.id,
  });
  return (
    <TabState query={budget} label={title(budget.data)} failed={t("budget.loadFailed")}>
      {(data) => (
        <Group label={title(data)}>
          <Row
            kind="property"
            title={t("budget.spent")}
            valueTone="strong"
            value={<BudgetFigure budget={data} label={title(data)} />}
          />
          {data.reservedUsd > 0 && (
            <Row kind="property" title={t("budget.reserved")} value={money(data.reservedUsd)} />
          )}
          {data.remainingUsd !== null && (
            <Row kind="property" title={t("budget.remaining")} value={money(data.remainingUsd)} />
          )}
          <Row
            kind="property"
            title={t("budget.cap")}
            value={
              data.limitUsd === null
                ? t("budget.noCap")
                : t("budget.perMonth", { money: money(data.limitUsd) })
            }
          />
        </Group>
      )}
    </TabState>
  );
}
