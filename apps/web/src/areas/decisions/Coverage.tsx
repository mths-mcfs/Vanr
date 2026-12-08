// How much of the work the official knowledge decided alone in the window: decided automatically, stopped
// by a rule, or a gap a person had to fill. The whole workspace's numbers go to whoever sees its usage; a
// sector's, also to its members. Anyone else gets a quiet line instead of an error.
import { isApiError } from "@vanr/client";
import { useApiQuery } from "@vanr/client/react";
import type { CoverageWindow } from "@vanr/contract";
import { Button, CoverageBar, ErrorState, Skeleton, Surface, Tabs, TabsList, TabsTrigger } from "@vanr/ui";
import type { ReactNode } from "react";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";

export const COVERAGE_WINDOWS = ["7d", "30d"] as const satisfies readonly CoverageWindow[];

type Missing = Exclude<CoverageWindow, (typeof COVERAGE_WINDOWS)[number]>;
const _everyWindow: Missing extends never ? true : Missing = true;
void _everyWindow;

export function CoveragePanel({
  workspaceId,
  sectorId,
  window,
  onWindowChange,
}: {
  workspaceId: string;
  sectorId: string | null;
  window: CoverageWindow;
  onWindowChange: (window: CoverageWindow) => void;
}) {
  const t = useMessages("decisions");
  const describe = useErrorMessage("decisions");
  const coverage = useApiQuery(
    "getDecisionCoverage",
    { workspaceId, query: { window, ...(sectorId !== null && { sectorId }) } },
    { retry: (failures, error) => !(isApiError(error) && error.status === 403) && failures < 3 },
  );
  const title = sectorId === null ? t("coverage.title.workspace") : t("coverage.title.sector");
  const forbidden = isApiError(coverage.error) && coverage.error.status === 403;

  let body: ReactNode;
  if (forbidden) body = <p className="decision-coverage__note">{t("coverage.forbidden")}</p>;
  else if (coverage.data !== undefined) {
    const { automatic, blocked, gaps, total } = coverage.data;
    body =
      total === 0 ? (
        <p className="decision-coverage__note">{t("coverage.empty")}</p>
      ) : (
        <>
          <CoverageBar
            label={t("coverage.label", { window: t(`coverage.window.${window}`) })}
            counts={{ auto: automatic, blocked, gap: gaps }}
            legend={{
              auto: t("coverage.legend.auto"),
              blocked: t("coverage.legend.blocked"),
              gap: t("coverage.legend.gap"),
            }}
          />
          <p className="decision-coverage__summary">
            {t("coverage.summary", { automatic, total, gaps, blocked })}
          </p>
        </>
      );
  } else if (coverage.isError)
    body = (
      <ErrorState
        title={t("coverage.failed")}
        description={describe(coverage.error)}
        action={<Button onClick={() => void coverage.refetch()}>{t("action.retry")}</Button>}
      />
    );
  else body = <Skeleton shape="block" />;

  return (
    <Surface as="section" className="decision-coverage" aria-label={title}>
      <div className="decision-coverage__head">
        <h2 className="decision-coverage__title">{title}</h2>
        <Tabs
          value={window}
          onValueChange={(value) => onWindowChange(COVERAGE_WINDOWS.find((each) => each === value) ?? "7d")}
        >
          <TabsList aria-label={t("coverage.window")}>
            {COVERAGE_WINDOWS.map((each) => (
              <TabsTrigger key={each} value={each}>
                {t(`coverage.window.${each}`)}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>
      {body}
    </Surface>
  );
}
