// What the debates of the last 90 days came to, over the debates the person sees: how many concluded,
// how many verdicts stood, whether anyone changed their mind after a challenge, the blind reads and,
// for who may see spend, the average cost. A sub-view of the list (`?view=metrics`), one row per figure.
import { useApiQuery } from "@vanr/client/react";
import { Button, Group, Row, Screen } from "@vanr/ui";
import { useErrorMessage } from "../../app/screens.tsx";
import { useLocale, useMessages } from "../../i18n/react.tsx";
import { BackLink, TextRow } from "./parts.tsx";
import { useMoney, useSeesSpend } from "./shared.tsx";

const DAYS = 90;

export function DebateMetrics({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("debates");
  const shell = useMessages("shell");
  return (
    <Screen width="narrow" className="debates">
      <BackLink route="debates" params={{ workspaceId }}>
        {shell("route.debates")}
      </BackLink>
      <MetricsBody workspaceId={workspaceId} label={t("metrics.toggle", { days: DAYS })} />
    </Screen>
  );
}

function MetricsBody({ workspaceId, label }: { workspaceId: string; label: string }) {
  const t = useMessages("debates");
  const common = useMessages("common");
  const describe = useErrorMessage("debates");
  const money = useMoney();
  const { locale } = useLocale();
  const count = new Intl.NumberFormat(locale);
  const seesSpend = useSeesSpend(workspaceId);
  const metrics = useApiQuery("listDebateMetrics", { workspaceId, query: { days: DAYS } });
  if (metrics.isPending)
    return (
      <Group label={label}>
        <TextRow tone="muted" role="status">
          {t("metrics.loading")}
        </TextRow>
      </Group>
    );
  if (metrics.isError && metrics.data === undefined)
    return (
      <Group label={label}>
        <div className="debate-text" data-tone="danger" role="alert">
          <div className="debate-text__body">
            {t("metrics.failed")}: {describe(metrics.error)}
          </div>
          <Button size="sm" variant="quiet" onClick={() => void metrics.refetch()}>
            {common("action.retry")}
          </Button>
        </div>
      </Group>
    );
  const m = metrics.data;
  // Spend comes only to who may see it; the number is shown only to them, and never as zero by default.
  const cost = seesSpend ? money(m.meanCostUsd) : null;
  const figures: { key: string; label: string; value: string }[] = [
    { key: "settled", label: t("metrics.settled"), value: count.format(m.settled) },
    { key: "accepted", label: t("metrics.accepted"), value: count.format(m.accepted) },
    { key: "reverted", label: t("metrics.reverted"), value: count.format(m.reverted30) },
    {
      key: "moved",
      label: t("metrics.moved"),
      value: t("metrics.moved.of", { changed: m.changedDebates, challenged: m.challenged }),
    },
    {
      key: "blind",
      label: t("metrics.blind"),
      value: t("metrics.blind.value", {
        debate: m.blindReviews.debate,
        single: m.blindReviews.single,
        tie: m.blindReviews.tie,
      }),
    },
    ...(cost === null ? [] : [{ key: "cost", label: t("metrics.cost"), value: cost }]),
  ];
  return (
    <>
      <Group label={label}>
        {figures.map((figure) => (
          <Row key={figure.key} kind="property" title={figure.label} value={figure.value} />
        ))}
      </Group>
      {m.theater && (
        <p className="debates__note" role="status">
          {t("metrics.theater")}
        </p>
      )}
    </>
  );
}
