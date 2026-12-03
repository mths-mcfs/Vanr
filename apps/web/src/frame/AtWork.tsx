// Who is at work, on the right of the tabs: the faces of the agents in a run and how many they are.
// Pressed, it opens what they are doing (see FloatingRunPanel.tsx).
import type { Agent } from "@vanr/contract";
import { AgentSigil, Skeleton, Ticker } from "@vanr/ui";
import { useMessages } from "../i18n/react.tsx";

/** How many faces fit before the count speaks for the rest. */
const FACES = 3;

export type AtWorkProps = {
  /** The agents in a run the person may see. */
  agents: readonly Agent[] | "loading" | "failed";
  open: boolean;
  /** The id of the panel it opens. */
  panelId: string;
  onToggle: () => void;
  onRetry: () => void;
};

export function AtWork({ agents, open, panelId, onToggle, onRetry }: AtWorkProps) {
  const t = useMessages("shell");
  const common = useMessages("common");
  return (
    <section className="at-work" aria-label={t("working.title")}>
      {agents === "loading" ? (
        <span className="at-work__loading" aria-busy="true">
          <Skeleton />
        </span>
      ) : agents === "failed" ? (
        <p className="at-work__failed" role="alert">
          <span>{t("working.failed")}</span>{" "}
          <button type="button" className="app-link-button" onClick={onRetry}>
            {common("action.retry")}
          </button>
        </p>
      ) : agents.length === 0 ? (
        <p className="vr-visually-hidden">{t("working.none")}</p>
      ) : (
        <button
          type="button"
          className="at-work__button"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          onClick={onToggle}
        >
          <span className="at-work__faces">
            {agents.slice(0, FACES).map((agent) => (
              <AgentSigil
                key={agent.id}
                agentId={agent.id}
                name={t("working.agent", { name: agent.name })}
                size="sm"
                working
              />
            ))}
          </span>
          <Ticker />
          <span className="at-work__count">{t("working.count", { count: agents.length })}</span>
        </button>
      )}
    </section>
  );
}
