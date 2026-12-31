import { type MutateOptions, useQueryClient } from "@tanstack/react-query";
import type { ApiError, ArgsOf, MethodName, ResultOf } from "@vanr/client";
import {
  type ApiMutationOptions,
  type KeyPrefix,
  prefixKey,
  useApiMutation,
  useApiQuery,
  useVanrClient,
} from "@vanr/client/react";
import { type ActorRef, can, type Debate, type DebateSpeaker } from "@vanr/contract";
import { SECTOR_TONES, type SectorTone, useToast } from "@vanr/ui";
import { useCallback, useMemo, useRef } from "react";
import { useErrorMessage } from "../../app/screens.tsx";
import { useLocale, useMessages } from "../../i18n/react.tsx";
import { useSession } from "../../session/react.tsx";
import { useSectorRoles } from "../wiki/page/Governance.tsx";

export const QUESTION_MAX = 200;
export const GOAL_MAX = 4_000;
export const SECTORS_MAX = 8;
export const SEATS_MAX = 20;
export const OPTION_MAX = 200;
export const OPTIONS_MIN = 2;
export const OPTIONS_MAX = 8;
export const CAP_MIN = 0.1;
export const CAP_MAX = 100;
export const ROUND_CHOICES = [1, 2, 3, 5, 10] as const;

export const isFinished = (debate: Pick<Debate, "status">) =>
  debate.status === "done" || debate.status === "canceled";

export type Directory = {
  name: (actor: ActorRef | DebateSpeaker) => string;
  people: readonly { id: string; name: string }[];
  /** The sectors the signed-in person can seat: live, and theirs (an admin, any). */
  sectors: readonly { id: string; name: string }[];
  peopleState: ListState;
  sectorsState: ListState;
  retry: () => void;
};

export type ListState = { status: "loading" } | { status: "failed"; error: unknown } | { status: "ready" };

function listState(query: { data: unknown; isError: boolean; error: unknown }): ListState {
  if (query.data !== undefined) return { status: "ready" };
  return query.isError ? { status: "failed", error: query.error } : { status: "loading" };
}

export function useDirectory(workspaceId: string): Directory {
  const t = useMessages("debates");
  const me = useMe(workspaceId);
  const admin = can(me.role, "configure");
  const peopleQuery = useApiQuery("listMembers", { workspaceId });
  const agentsQuery = useApiQuery("listAgents", { workspaceId });
  const sectorsQuery = useApiQuery("listSectors", { workspaceId, query: { archived: "1" } });
  const live = useMemo(
    () => (sectorsQuery.data ?? []).filter((sector) => sector.archivedAt === null),
    [sectorsQuery.data],
  );
  const liveIds = useMemo(() => live.map((sector) => sector.id), [live]);
  const roles = useSectorRoles(workspaceId, liveIds, me.id || undefined, !admin && sectorsQuery.isSuccess);
  return useMemo(() => {
    const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
    const people = (peopleQuery.data ?? []).map((m) => ({ id: m.userId, name: m.name })).sort(byName);
    const sectors = live
      .filter((sector) => admin || roles?.has(sector.id))
      .map((sector) => ({ id: sector.id, name: sector.name }))
      .sort(byName);
    const names = new Map<string, string>([
      ...people.map((p) => [`person:${p.id}`, p.name] as const),
      ...(agentsQuery.data ?? []).map((a) => [`agent:${a.id}`, a.name] as const),
      ...(sectorsQuery.data ?? []).map((sector) => [`sector:${sector.id}`, sector.name] as const),
    ]);
    const sectorsState =
      sectorsQuery.data !== undefined && !admin && roles === undefined
        ? ({ status: "loading" } as const)
        : listState(sectorsQuery);
    return {
      name: (actor) => names.get(`${actor.type}:${actor.id}`) ?? t("someone"),
      people,
      sectors,
      peopleState: listState(peopleQuery),
      sectorsState,
      retry: () => {
        if (peopleQuery.data === undefined) void peopleQuery.refetch();
        if (sectorsQuery.data === undefined) void sectorsQuery.refetch();
      },
    };
  }, [peopleQuery, agentsQuery, sectorsQuery, live, roles, admin, t]);
}

/** The signed-in person and their role in this workspace. */
export function useMe(workspaceId: string): { id: string; role: Parameters<typeof can>[0] } {
  const { me } = useSession();
  const role = me?.workspaces.find((workspace) => workspace.id === workspaceId)?.role ?? "member";
  return { id: me?.user.id ?? "", role };
}

export function useSeesSpend(workspaceId: string): boolean {
  return can(useMe(workspaceId).role, "view_usage");
}

type StallInfo = { agentId: string | null; reason: string; round: number; pseudonym?: string | null };

/**
 * Who a stuck debate waits on, as far as the person may know: never the agent while the debate is blind
 * (its letter, if the server sends one, or no one in particular); once revealed, the agent, or its letter
 * when the server names none.
 */
export function stalledBy(
  info: StallInfo,
  anonymous: boolean,
): { kind: "agent"; agentId: string } | { kind: "letter"; letter: string } | { kind: "someone" } {
  const letter = info.pseudonym ?? null;
  if (!anonymous && info.agentId !== null) return { kind: "agent", agentId: info.agentId };
  return letter !== null ? { kind: "letter", letter } : { kind: "someone" };
}

export const charCount = (text: string) => [...text].length;

/**
 * A latch for an action that must start once: a second click before the screen redraws (when a pending
 * flag would disable the button) is dropped. `start` gets `done`, to call when the request settles.
 */
export function useOnce(): (start: (done: () => void) => void) => void {
  const busy = useRef(false);
  return useCallback((start) => {
    if (busy.current) return;
    busy.current = true;
    start(() => {
      busy.current = false;
    });
  }, []);
}

export function usdText(usd: number | null | undefined, locale: string): string | null {
  if (typeof usd !== "number" || !Number.isFinite(usd)) return null;
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 4,
  }).format(usd);
}

export function useMoney(): (usd: number | null | undefined) => string | null {
  const { locale } = useLocale();
  return useMemo(() => (usd: number | null | undefined) => usdText(usd, locale), [locale]);
}

type Hosted = Pick<Debate, "createdBy" | "requesterUserId" | "leadUserId">;

export const startedBy = (debate: Hosted, userId: string) =>
  (debate.createdBy.type === "person" && debate.createdBy.id === userId) ||
  debate.requesterUserId === userId ||
  debate.leadUserId === userId;

export const takesPart = (debate: Hosted & Pick<Debate, "userIds">, userId: string) =>
  startedBy(debate, userId) || debate.userIds.includes(userId);

export const needsMe = (debate: Debate, userId: string) =>
  (debate.status === "open" && debate.waitingUserIds.includes(userId)) ||
  (debate.status === "stalled" && startedBy(debate, userId));

export type DebateState =
  | "yourTurn"
  | "arguing"
  | "waitingPeople"
  | "summing"
  | "stuck"
  | "done"
  | "canceled";

export function stateOf(debate: Debate, userId: string): DebateState {
  if (debate.status === "done") return "done";
  if (debate.status === "canceled") return "canceled";
  if (debate.status === "stalled") return "stuck";
  if (debate.waitingUserIds.includes(userId)) return "yourTurn";
  if (debate.phase === "concluding") return "summing";
  if (debate.phase === "human_turn") return "waitingPeople";
  return "arguing";
}

export const waitsOnMe = (state: DebateState, debate: Debate, userId: string) =>
  state === "yourTurn" || (state === "stuck" && startedBy(debate, userId));

export function sectorTone(sectorId: string): SectorTone {
  let hash = 0;
  for (const char of sectorId) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return SECTOR_TONES[hash % SECTOR_TONES.length] ?? "ink";
}

export function sectorsOf(debate: Pick<Debate, "speakers" | "sectorIds">): string[] {
  return [
    ...new Set([
      ...debate.speakers.filter((seat) => seat.type === "sector").map((seat) => seat.id),
      ...(debate.sectorIds ?? []),
    ]),
  ];
}

export function seatsOf(debate: Pick<Debate, "speakers" | "agentIds" | "userIds">): DebateSpeaker[] {
  const seen = new Set(debate.speakers.map((s) => `${s.type}:${s.id}`));
  return [
    ...debate.speakers,
    ...debate.agentIds.filter((id) => !seen.has(`agent:${id}`)).map((id) => ({ type: "agent" as const, id })),
    ...debate.userIds
      .filter((id) => !seen.has(`person:${id}`))
      .map((id) => ({ type: "person" as const, id })),
  ];
}

/** The reads a change on one debate makes stale: its own and the list it shows in. */
export function debateKeys(workspaceId: string, debateId: string): KeyPrefix[] {
  return [
    { method: "getDebate", args: { workspaceId, debateId } },
    { method: "listDebates", args: { workspaceId } },
  ];
}

export function useDebateOutcome(workspaceId: string, debateId: string) {
  const toast = useToast();
  const describe = useErrorMessage("debates");
  const queries = useQueryClient();
  const client = useVanrClient();
  const refresh = () =>
    Promise.all(
      debateKeys(workspaceId, debateId).map((prefix) =>
        queries.invalidateQueries({ queryKey: prefixKey(client, prefix) }),
      ),
    ).then(() => undefined);
  return {
    done: (title: string) => toast.push({ tone: "success", title }),
    failed: (error: unknown) => {
      toast.push({ tone: "danger", title: describe(error) });
      // A 409 means someone else moved the debate first: show it as it is now.
      void refresh();
    },
    refresh,
  };
}

export function useLatchedMutation<K extends MethodName>(method: K, options?: ApiMutationOptions<K>) {
  const pending = useRef<{
    callbacks?: MutateOptions<ResultOf<K>, ApiError, ArgsOf<K>>;
    done?: () => void;
  }>({});
  const mutation = useApiMutation(method, {
    ...options,
    onSuccess: async (data, args, onMutateResult, context) => {
      await options?.onSuccess?.(data, args, onMutateResult, context);
      await pending.current.callbacks?.onSuccess?.(data, args, onMutateResult, context);
    },
    onError: async (error, args, onMutateResult, context) => {
      await options?.onError?.(error, args, onMutateResult, context);
      await pending.current.callbacks?.onError?.(error, args, onMutateResult, context);
    },
    onSettled: async (data, error, args, onMutateResult, context) => {
      try {
        await options?.onSettled?.(data, error, args, onMutateResult, context);
        await pending.current.callbacks?.onSettled?.(data, error, args, onMutateResult, context);
      } finally {
        const finish = pending.current.done;
        pending.current = {};
        finish?.();
      }
    },
  });
  const once = useOnce();
  const fire = (args: ArgsOf<K>, callbacks?: MutateOptions<ResultOf<K>, ApiError, ArgsOf<K>>) =>
    once((done) => {
      pending.current = { ...(callbacks !== undefined && { callbacks }), done };
      mutation.mutate(args);
    });
  return { ...mutation, fire };
}
