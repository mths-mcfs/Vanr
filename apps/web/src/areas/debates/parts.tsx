import type { Debate, DebateSpeaker } from "@vanr/contract";
import { AgentSigil, Avatar, Button, Icon, Menu, MenuContent, MenuTrigger, Tile } from "@vanr/ui";
import { ArrowLeft, Building2, MessagesSquare, MoreHorizontal } from "lucide-react";
import type { ReactNode } from "react";
import { AppLink } from "../../app/navigation.tsx";
import { useMessages } from "../../i18n/react.tsx";
import type { ParamsOf, RouteId } from "../../routes.ts";
import { type DebateState, type Directory, sectorsOf, sectorTone, stateOf, waitsOnMe } from "./shared.tsx";

export function DebateTile({ debate, size = "md" }: { debate: Debate; size?: "md" | "sm" }) {
  const first = sectorsOf(debate)[0];
  return <Tile tone={first === undefined ? "ink" : sectorTone(first)} icon={MessagesSquare} size={size} />;
}

export function useStateOf(): (
  debate: Debate,
  me: string,
) => { state: DebateState; text: string; mine: boolean } {
  const t = useMessages("debates");
  return (debate, me) => {
    const state = stateOf(debate, me);
    return { state, text: t(`state.${state}`), mine: waitsOnMe(state, debate, me) };
  };
}

export function useRoundLabel(): (debate: Pick<Debate, "round" | "roundLimit">) => string {
  const t = useMessages("debates");
  return ({ round, roundLimit }) => {
    if (roundLimit === 0) return t("row.vote");
    if (round === 0) return t("row.opening");
    return t("row.round", { round: Math.min(round, roundLimit), limit: roundLimit });
  };
}

export function useOutcomeOf(): (debate: Debate) => string {
  const t = useMessages("debates");
  return (debate) => {
    if (debate.status === "canceled") return t("state.canceled");
    if (debate.veto !== null) return t("graph.verdictVetoed");
    if (debate.verdictState?.state === "accepted") return t("graph.verdictAccepted");
    if (debate.verdictState?.state === "reverted") return t("graph.verdictReverted");
    return t("graph.verdictPending");
  };
}

export function SeatFace({ seat, directory }: { seat: DebateSpeaker; directory: Directory }) {
  if (seat.type === "sector") return <Tile tone={sectorTone(seat.id)} icon={Building2} size="sm" />;
  const name = directory.name(seat);
  return seat.type === "agent" ? (
    <AgentSigil agentId={seat.id} name={name} size="sm" aria-hidden="true" />
  ) : (
    <Avatar name={name} size="sm" aria-hidden="true" />
  );
}

export function TextRow({
  label,
  tone,
  children,
  role,
}: {
  label?: ReactNode;
  tone?: "strong" | "muted" | "danger" | "decision";
  children: ReactNode;
  role?: "status" | "alert";
}) {
  return (
    <div className="debate-text" data-tone={tone} role={role}>
      {label !== undefined && <span className="debate-text__label">{label}</span>}
      <div className="debate-text__body">{children}</div>
    </div>
  );
}

export function BackLink<Id extends RouteId>({
  route,
  params,
  search = {},
  children,
}: {
  route: Id;
  params: ParamsOf<Id>;
  search?: Record<string, string>;
  children: ReactNode;
}) {
  return (
    <AppLink className="debate-back" route={route} params={params} search={search} exact>
      <Icon icon={ArrowLeft} size="sm" />
      {children}
    </AppLink>
  );
}

export function MoreMenu({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button variant="quiet" aria-label={label} icon={<Icon icon={MoreHorizontal} size="sm" />} />
      </MenuTrigger>
      <MenuContent align="end">{children}</MenuContent>
    </Menu>
  );
}
