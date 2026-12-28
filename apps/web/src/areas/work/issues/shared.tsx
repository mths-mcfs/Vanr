import { useApiQuery } from "@vanr/client/react";
import { type ActorRef, can, type IssueColumn, type IssuePriority, type IssueStage } from "@vanr/contract";
import { GroupLabel, useToast } from "@vanr/ui";
import { createContext, type ReactNode, useContext, useId, useMemo } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useSession } from "../../../session/react.tsx";

export const TITLE_MAX = 300;
export const DESCRIPTION_MAX = 50_000;
export const CRITERIA_MAX = 50;
export const CRITERION_MAX = 500;
export const COMMENT_MAX = 20_000;
export const SEARCH_MAX = 200;

export const STAGES = [
  "todo",
  "in_progress",
  "reviewing",
  "done",
  "canceled",
] as const satisfies readonly IssueStage[];
export const PRIORITIES = [
  "none",
  "low",
  "medium",
  "high",
  "urgent",
] as const satisfies readonly IssuePriority[];

export const ISSUES_REFRESH_MS = 60_000;

export const isClosed = (stage: IssueStage) => stage === "done" || stage === "canceled";

export function useColumnName() {
  const t = useMessages("work");
  return (column: Pick<IssueColumn, "name" | "stage">) =>
    column.name.trim() === "" ? t(`stage.${column.stage}`) : column.name;
}

export const NOBODY = "none";

export const actorValue = (actor: ActorRef | null): string =>
  actor === null ? NOBODY : `${actor.type}:${actor.id}`;

export function actorFromValue(value: string): ActorRef | null {
  const at = value.indexOf(":");
  if (at < 0) return null;
  const type = value.slice(0, at);
  const id = value.slice(at + 1);
  return (type === "agent" || type === "person") && id !== "" ? { type, id } : null;
}

export type Actors = {
  name: (actor: ActorRef | null) => string;
  people: readonly { id: string; name: string; handle: string }[];
  agents: readonly { id: string; name: string; handle: string; reachable: boolean }[];
  reachable: readonly { id: string; name: string; handle: string }[];
};

export function useActors(workspaceId: string): Actors {
  const t = useMessages("work");
  const members = useApiQuery("listMembers", { workspaceId });
  const agents = useApiQuery("listAgents", { workspaceId });
  return useMemo(() => {
    const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
    const people = (members.data ?? [])
      .map((member) => ({ id: member.userId, name: member.name, handle: member.handle }))
      .sort(byName);
    const live = (agents.data ?? [])
      .filter((agent) => agent.archivedAt === null)
      .map((agent) => ({ id: agent.id, name: agent.name, handle: agent.handle, reachable: agent.reachable }))
      .sort(byName);
    const names = new Map<string, string>([
      ...people.map((person) => [`person:${person.id}`, person.name] as const),
      ...(agents.data ?? []).map((agent) => [`agent:${agent.id}`, agent.name] as const),
    ]);
    return {
      name: (actor) => (actor === null ? t("someone") : (names.get(actorValue(actor)) ?? t("someone"))),
      people,
      agents: live,
      reachable: live.filter((agent) => agent.reachable),
    };
  }, [members.data, agents.data, t]);
}

export function usePrincipal(workspaceId: string): { id: string; name: string } | null {
  const principal = useApiQuery("getPrincipalAgent", { workspaceId });
  const agent = principal.data;
  if (agent === undefined || agent.archivedAt !== null || !agent.reachable) return null;
  return { id: agent.id, name: agent.name };
}

export const PartLevel = createContext<"h2" | "h3">("h2");

export function Part({ label, children }: { label: ReactNode; children: ReactNode }) {
  const id = useId();
  const level = useContext(PartLevel);
  return (
    <section className="work-part" aria-labelledby={id}>
      <GroupLabel as={level} id={id}>
        {label}
      </GroupLabel>
      {children}
    </section>
  );
}

export function useMyId(): string {
  return useSession().me?.user.id ?? "";
}

export function useSeesUsage(workspaceId: string): boolean {
  const { me } = useSession();
  const role = me?.workspaces.find((workspace) => workspace.id === workspaceId)?.role ?? "member";
  return can(role, "view_usage");
}

export function useConfigures(workspaceId: string): boolean {
  const { me } = useSession();
  const role = me?.workspaces.find((workspace) => workspace.id === workspaceId)?.role ?? "member";
  return can(role, "configure");
}

export function useOutcome() {
  const toast = useToast();
  const describe = useErrorMessage("work");
  return {
    done: (title: string) => toast.push({ tone: "success", title }),
    failed: (error: unknown, title?: string) =>
      toast.push({
        tone: "danger",
        title: title ?? describe(error),
        ...(title !== undefined && { description: describe(error) }),
      }),
  };
}

const ITEM = /^\s*(?:[-*]\s+)?\[[ xX]?\]\s*(.*)$|^\s*[-*]\s+(.*)$|^\s*[-*]\s*$/;

export function splitCriteria(text: string): { description: string; criteria: string[] } {
  const criteria: string[] = [];
  const kept: string[] = [];
  for (const line of text.split("\n")) {
    const match = ITEM.exec(line);
    if (match === null) {
      kept.push(line);
      continue;
    }
    const item = (match[1] ?? match[2] ?? "").trim();
    if (item !== "") criteria.push(item);
  }
  return { description: kept.join("\n").trim(), criteria };
}

const STEP = 1024;

export function positionBetween(before: number | undefined, after: number | undefined): number {
  if (before === undefined && after === undefined) return 0;
  if (before === undefined) return (after ?? 0) - STEP;
  if (after === undefined) return before + STEP;
  return (before + after) / 2;
}

export function StageDot({ stage }: { stage: IssueStage }) {
  return <span className={`work-stage work-stage--${stage}`} aria-hidden="true" />;
}

export function PriorityMark({ priority }: { priority: IssuePriority }) {
  const t = useMessages("work");
  if (priority === "none") return null;
  const level = PRIORITIES.indexOf(priority);
  return (
    <span
      className={`work-priority work-priority--${priority}`}
      role="img"
      aria-label={t("priority.label", { level: t(`priority.${priority}`) })}
    >
      {[1, 2, 3, 4].map((tick) => (
        <span key={tick} className={tick <= level ? "work-priority__tick is-on" : "work-priority__tick"} />
      ))}
    </span>
  );
}

export function CriteriaMark({ criteria }: { criteria: readonly { id: string; done: boolean }[] }) {
  const t = useMessages("work");
  if (criteria.length === 0) return null;
  const done = criteria.filter((criterion) => criterion.done).length;
  return (
    <span
      className="work-criteria"
      role="img"
      aria-label={t("criteria.progress", { done, total: criteria.length })}
    >
      {criteria.length <= 10 &&
        criteria.map((criterion) => (
          <span
            key={criterion.id}
            className={criterion.done ? "work-criteria__notch is-on" : "work-criteria__notch"}
          />
        ))}
      <span className="work-criteria__count" aria-hidden="true">
        {done}/{criteria.length}
      </span>
    </span>
  );
}
