// What the process screens share: the reads a change makes stale, the state badges of a process and a run, a
// sector's tone, the text of a spec issue, a JSON object typed in a box, the sectors by name and which of them
// the person manages.
import { useQueries, useQueryClient } from "@tanstack/react-query";
import {
  type KeyPrefix,
  prefixKey,
  queryKey,
  shouldRetry,
  useApiQuery,
  useVanrClient,
} from "@vanr/client/react";
import { can, type Process, type ProcessRunStatus, type ProcessStatus } from "@vanr/contract";
import { Chip, SECTOR_TONES, type SectorTone, StatusBadge, useToast, type WorkStatus } from "@vanr/ui";
import { useCallback, useMemo } from "react";
import { useErrorMessage } from "../../app/screens.tsx";
import { useLocale, useMessages } from "../../i18n/react.tsx";
import { useSession } from "../../session/react.tsx";
import type { ProcessSpec, ProcessSpecIssue } from "./spec.ts";

/** The reads a change to one process makes stale. */
export function processKeys(workspaceId: string, processId: string): KeyPrefix[] {
  return [
    { method: "getProcess", args: { workspaceId, processId } },
    { method: "listProcesses", args: { workspaceId } },
    { method: "listProcessVersions", args: { workspaceId, processId } },
    { method: "listProcessRuns", args: { workspaceId, processId } },
  ];
}

/** Says a change went through, or why it didn't, and reloads what it touched. */
export function useOutcome(workspaceId: string, processId: string) {
  const toast = useToast();
  const describe = useErrorMessage("processes");
  const queries = useQueryClient();
  const client = useVanrClient();
  const refresh = useCallback(
    () =>
      Promise.all(
        processKeys(workspaceId, processId).map((prefix) =>
          queries.invalidateQueries({ queryKey: prefixKey(client, prefix) }),
        ),
      ).then(() => undefined),
    [workspaceId, processId, queries, client],
  );
  return {
    done: (title: string) => toast.push({ tone: "success", title }),
    failed: (error: unknown) => toast.push({ tone: "danger", title: describe(error) }),
    describe,
    refresh,
  };
}

/**
 * The sectors of the workspace, archived ones included so a process in one still finds its sector, a sector by
 * id and its name. `live` leaves the archived ones out, for the pickers.
 */
export function useSectors(workspaceId: string) {
  const query = useApiQuery("listSectors", { workspaceId, query: { archived: "1" } });
  return useMemo(() => {
    const live = (query.data ?? []).filter((sector) => sector.archivedAt === null);
    const byId = new Map((query.data ?? []).map((sector) => [sector.id, sector]));
    return {
      live,
      sector: (id: string) => byId.get(id),
      name: (id: string) => byId.get(id)?.name ?? id,
      query,
    };
  }, [query]);
}

/**
 * Which sectors' processes the signed-in person may change: all of them for a workspace admin, else the sectors
 * they lead, the server's own rule (`sectorProcessAccess`). The server decides every write; this only hides the
 * controls that would be refused. A sector whose members cannot be read counts as not managed.
 */
export function useManagedSectors(workspaceId: string, sectorIds: readonly string[]) {
  const { me } = useSession();
  const client = useVanrClient();
  const userId = me?.user.id ?? "";
  const role = me?.workspaces.find((workspace) => workspace.id === workspaceId)?.role ?? "member";
  const admin = can(role, "configure");
  const leads = useQueries({
    queries: (admin ? [] : sectorIds).map((sectorId) => {
      const args = { workspaceId, sectorId };
      return {
        queryKey: queryKey(client, "listSectorMembers", args),
        queryFn: ({ signal }: { signal: AbortSignal }) => client.call("listSectorMembers", args, { signal }),
        retry: shouldRetry,
      };
    }),
  });
  const led = new Set<string>();
  let settled = true;
  (admin ? [] : sectorIds).forEach((sectorId, index) => {
    const read = leads[index];
    if (read?.isPending) settled = false;
    if (read?.data?.some((member) => member.userId === userId && member.role === "lead")) led.add(sectorId);
  });
  return {
    admin,
    /** Whether every membership needed has been read. */
    settled,
    manages: (sectorId: string) => admin || led.has(sectorId),
  };
}

/** A sector always wears the same tone, picked from its id, so every screen agrees. */
export function sectorTone(sectorId: string): SectorTone {
  let hash = 0;
  for (const char of sectorId) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return SECTOR_TONES[hash % SECTOR_TONES.length] ?? "ink";
}

export function ProcessState({ process }: { process: Pick<Process, "status"> }) {
  const t = useMessages("processes");
  return (
    <Chip className="processes__state" data-status={process.status}>
      {t(`status.${process.status}`)}
    </Chip>
  );
}

export const PROCESS_STATUSES = [
  "active",
  "draft",
  "paused",
  "archived",
] as const satisfies readonly ProcessStatus[];

const RUN_BADGE: Record<ProcessRunStatus, WorkStatus> = {
  queued: "running",
  running: "running",
  waiting: "awaiting-approval",
  paused: "paused",
  succeeded: "done",
  failed: "failed",
  canceled: "failed",
};

export const RUN_STATUSES = Object.keys(RUN_BADGE) as ProcessRunStatus[];

export function RunState({ status }: { status: ProcessRunStatus }) {
  const t = useMessages("processes");
  return <StatusBadge status={RUN_BADGE[status]} label={t(`run.status.${status}`)} />;
}

/** A run that has not ended can still be canceled. */
export const runOpen = (status: ProcessRunStatus) =>
  status === "queued" || status === "running" || status === "waiting" || status === "paused";

/** The text of a spec issue, in the interface language. */
export function useIssueText() {
  const t = useMessages("processes");
  return (issue: ProcessSpecIssue) => {
    const steps = issue.stepIds.join(", ");
    switch (issue.code) {
      case "schema":
        return (issue.path ?? []).length > 0
          ? t("issue.schemaAt", { path: (issue.path ?? []).join(" › "), message: issue.message })
          : t("issue.schema", { message: issue.message });
      case "empty":
        return t("issue.empty");
      case "duplicate_step_id":
        return t("issue.duplicate_step_id", { steps });
      case "unknown_step":
        return t("issue.unknown_step", { steps });
      case "duplicate_edge":
        return t("issue.duplicate_edge", { steps });
      case "self_loop":
        return t("issue.self_loop", { steps });
      case "entry_missing":
        return t("issue.entry_missing");
      case "entry_has_incoming":
        return t("issue.entry_has_incoming", { steps });
      case "cycle":
        return t("issue.cycle", { steps: issue.stepIds.join(" → ") });
      case "unreachable":
        return t("issue.unreachable", { steps });
      case "context_not_upstream":
        return t("issue.context_not_upstream", { steps });
      case "cap_exceeds_process":
        return t("issue.cap_exceeds_process", { steps });
      default:
        return issue.message;
    }
  };
}

/** The issues a spec still has, as a list; nothing when there are none. */
export function IssueList({ issues, label }: { issues: readonly ProcessSpecIssue[]; label: string }) {
  const text = useIssueText();
  if (issues.length === 0) return null;
  return (
    <ul className="processes__issues" aria-label={label}>
      {issues.map((issue, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: issues have no id and keep their order.
        <li key={index}>{text(issue)}</li>
      ))}
    </ul>
  );
}

/** Reads a box that should hold a JSON object; empty is the empty object. */
export function readJsonObject(text: string): { ok: true; value: Record<string, unknown> } | { ok: false } {
  if (text.trim() === "") return { ok: true, value: {} };
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? { ok: true, value: value as Record<string, unknown> }
      : { ok: false };
  } catch {
    return { ok: false };
  }
}

/** A JSON value shown as it is. */
export function JsonView({ value, label }: { value: unknown; label: string }) {
  return (
    <figure className="processes__figure" aria-label={label}>
      <pre className="processes__pre">{JSON.stringify(value, null, 2)}</pre>
    </figure>
  );
}

/** Dates and times in the person's language. */
export function useDateTime() {
  const { locale } = useLocale();
  return useMemo(() => {
    const format = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
    return (iso: string) => format.format(new Date(iso));
  }, [locale]);
}

/** A length of time in the person's language, from milliseconds. */
export function useDuration() {
  const t = useMessages("processes");
  return (ms: number) => {
    if (ms < 1000) return t("duration.ms", { count: Math.max(0, Math.round(ms)) });
    if (ms < 60_000) return t("duration.s", { count: Math.round(ms / 1000) });
    if (ms < 3600_000) return t("duration.min", { count: Math.round(ms / 60_000) });
    if (ms < 86_400_000) return t("duration.h", { count: Math.round(ms / 3600_000) });
    return t("duration.d", { count: Math.round(ms / 86_400_000) });
  };
}

/** The spec's size, for a line under a draft. */
export function useSpecSummary() {
  const t = useMessages("processes");
  return (spec: Pick<ProcessSpec, "steps" | "edges">) =>
    `${t("count.steps", { count: spec.steps.length })} · ${t("count.edges", { count: spec.edges.length })}`;
}
