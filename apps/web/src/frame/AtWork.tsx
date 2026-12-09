// Who is at work, on the right of the tabs: the Principal Agent's face while it is in a run, and how many
// runs are going. Pressed, it opens what they are doing (see FloatingRunPanel.tsx).
import type { Agent } from "@vanr/contract";
import { AgentSigil, Skeleton, Ticker } from "@vanr/ui";
import { useMessages } from "../i18n/react.tsx";

export type AtWorkProps = {
  /** The Principal Agent while it is in a run, and the runs the person may see. */
  atWork: { principal: Agent | null; runs: number } | "loading" | "failed";
  open: boolean;
  /** The id of the panel it opens. */
  panelId: string;
  onToggle: () => void;
  onRetry: () => void;
};

export function AtWork({ atWork, open, panelId, onToggle, onRetry }: AtWorkProps) {
  const t = useMessages("shell");
  const common = useMessages("common");
  return (
    <section className="at-work" aria-label={t("working.title")}>
      {atWork === "loading" ? (
        <span className="at-work__loading" aria-busy="true">
          <Skeleton />
        </span>
      ) : atWork === "failed" ? (
        <p className="at-work__failed" role="alert">
          <span>{t("working.failed")}</span>{" "}
          <button type="button" className="app-link-button" onClick={onRetry}>
            {common("action.retry")}
          </button>
        </p>
      ) : atWork.runs === 0 ? (
        <p className="vr-visually-hidden">{t("working.none")}</p>
      ) : (
        <button
          type="button"
          className="at-work__button"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          onClick={onToggle}
        >
          {atWork.principal !== null && (
            <span className="at-work__faces">
              <AgentSigil
                agentId={atWork.principal.id}
                name={t("working.agent", { name: atWork.principal.name })}
                size="sm"
                working
              />
            </span>
          )}
          <Ticker />
          <span className="at-work__count">{t("working.count", { count: atWork.runs })}</span>
        </button>
      )}
    </section>
  );
}
