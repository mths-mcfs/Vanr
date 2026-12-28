import { useApiQuery } from "@vanr/client/react";
import { can, type Role } from "@vanr/contract";
import { AgentSigil, Icon, SECTOR_TONES, type SectorTone, Tile, type TileSize, useToast } from "@vanr/ui";
import { ChevronRight, type LucideIcon } from "lucide-react";
import { type ReactNode, useMemo } from "react";
import { useErrorMessage } from "../../app/screens.tsx";
import { useLocale, useMessages } from "../../i18n/react.tsx";
import { useSession } from "../../session/react.tsx";
import { shortDateTime } from "./format.ts";

export type Me = { userId: string; role: Role };

/** The signed-in person in this workspace. */
export function useMe(workspaceId: string): Me {
  const { me } = useSession();
  const role = me?.workspaces.find((workspace) => workspace.id === workspaceId)?.role ?? "member";
  return { userId: me?.user.id ?? "", role };
}

export const mayManageAgents = (me: Me) => can(me.role, "manage_agents");

export type Directory = {
  agentName: (agentId: string) => string;
  agentOwner: (agentId: string) => string | undefined;
  personName: (userId: string | null) => string;
  isMember: (userId: string) => boolean;
};

export function useDirectory(workspaceId: string): Directory {
  const t = useMessages("control");
  const members = useApiQuery("listMembers", { workspaceId });
  const agents = useApiQuery("listAgents", { workspaceId });
  return useMemo(() => {
    const people = new Map((members.data ?? []).map((member) => [member.userId, member.name]));
    const byId = new Map((agents.data ?? []).map((agent) => [agent.id, agent]));
    return {
      agentName: (agentId) => byId.get(agentId)?.name ?? t("someone"),
      agentOwner: (agentId) => byId.get(agentId)?.ownerUserId,
      isMember: (userId) => people.has(userId),
      personName: (userId) => (userId === null ? undefined : people.get(userId)) ?? t("someone"),
    };
  }, [members.data, agents.data, t]);
}

export function useOutcome() {
  const toast = useToast();
  const describe = useErrorMessage("control");
  return {
    done: (title: string) => toast.push({ tone: "success", title }),
    failed: (error: unknown) => toast.push({ tone: "danger", title: describe(error) }),
    warn: (title: string) => toast.push({ tone: "warning", title }),
  };
}

export function sectorTone(sectorId: string): SectorTone {
  let hash = 0;
  for (const char of sectorId) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return SECTOR_TONES[hash % SECTOR_TONES.length] ?? "ink";
}

export function SourceTile({
  agentId,
  sectorId,
  icon,
  size = "md",
}: {
  agentId: string;
  sectorId?: string | null;
  icon: LucideIcon;
  size?: TileSize;
}) {
  if (sectorId !== undefined && sectorId !== null)
    return <Tile tone={sectorTone(sectorId)} icon={icon} size={size} />;
  return (
    <Tile size={size}>
      <AgentSigil agentId={agentId} name="" aria-hidden="true" />
    </Tile>
  );
}

export function Passage({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section className="control-passage" aria-label={label}>
      <h4 className="control-passage__label">{label}</h4>
      {children}
    </section>
  );
}

export function Line({ children, tone }: { children: ReactNode; tone?: "danger" | "decision" }) {
  return (
    <p className="control-line" data-tone={tone}>
      {children}
    </p>
  );
}

export type TrailEntry = { at: string; text: string };

export function Trail({ label, entries }: { label: string; entries: readonly TrailEntry[] }) {
  const { locale } = useLocale();
  return (
    <details className="control-trail">
      <summary className="vr-row vr-row--property" data-interactive data-trailing>
        <span className="vr-row__title">{label}</span>
        <Icon icon={ChevronRight} className="vr-row__chevron control-trail__chevron" />
      </summary>
      <ol>
        {entries.map((entry, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a trail only grows at its end
          <li key={index}>
            <time dateTime={entry.at}>{shortDateTime(entry.at, locale)}</time>
            <span>{entry.text}</span>
          </li>
        ))}
      </ol>
    </details>
  );
}
