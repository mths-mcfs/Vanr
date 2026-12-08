// What a sector can be granted, by kind, with the names the person knows them by. Each kind's list is
// asked only while it is needed: for a grant on screen or the kind picked in the form.
import { useApiQuery } from "@vanr/client/react";
import type { SectorGrantKind, SectorGrantMode } from "@vanr/contract";

export const GRANT_KINDS: readonly SectorGrantKind[] = [
  "agent",
  "connection",
  "credential",
  "database",
  "mail_connection",
  "runner",
  "runner_folder",
];

export const GRANT_MODES: readonly SectorGrantMode[] = ["read", "use", "write"];

export type Resource = { id: string; name: string };

export type Resources = {
  /** The resources of a kind to pick from; null when the kind is typed by id or its list did not load. */
  options: (kind: SectorGrantKind) => Resource[] | null;
  /** A resource's name, or its id when it is not known. */
  name: (kind: SectorGrantKind, id: string) => string;
};

export function useResources(workspaceId: string, wanted: ReadonlySet<SectorGrantKind>): Resources {
  const args = { workspaceId };
  const on = (kind: SectorGrantKind) => ({ enabled: wanted.has(kind) });
  const agents = useApiQuery("listAgents", args, on("agent"));
  const connections = useApiQuery("listConnectors", args, on("connection"));
  const credentials = useApiQuery("listCredentials", args, on("credential"));
  const bases = useApiQuery("listBases", args, on("database"));
  const mail = useApiQuery("listMailAccounts", args, on("mail_connection"));
  const runners = useApiQuery("listRunners", args, on("runner"));

  const lists: Record<SectorGrantKind, Resource[] | undefined> = {
    agent: agents.data
      ?.filter((agent) => agent.archivedAt === null)
      .map((agent) => ({ id: agent.id, name: agent.name })),
    connection: connections.data?.map((each) => ({ id: each.id, name: each.label || each.connector })),
    credential: credentials.data?.map((each) => ({ id: each.id, name: each.label })),
    database: bases.data?.map((base) => ({ id: base.id, name: base.title })),
    mail_connection: mail.data?.map((account) => ({
      id: account.id,
      name: account.label || account.address,
    })),
    runner: runners.data?.map((runner) => ({ id: runner.id, name: runner.name })),
    runner_folder: undefined,
  };
  return {
    options: (kind) => {
      const list = lists[kind];
      return list === undefined ? null : [...list].sort((a, b) => a.name.localeCompare(b.name));
    },
    name: (kind, id) => lists[kind]?.find((each) => each.id === id)?.name ?? id,
  };
}
