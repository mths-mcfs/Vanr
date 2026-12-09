// What a sector can be granted, by kind, with the names the person knows them by. Each kind's list is
// asked only while it is needed: for a grant on screen or the kind picked in the form. Only what the
// server would grant is offered: no revoked credential or runner, the workspace's own connectors next to
// the catalog's, external SQL data sources, and each folder a runner shares as `<runnerId>:<path>`, the id the server
// checks. A sector runs on itself, not on an agent: an `agent` grant is never offered, and one left from before
// still shows by its agent's name.
import { useApiQuery } from "@vanr/client/react";
import type { SectorGrantKind, SectorGrantMode } from "@vanr/contract";

/** The kinds the grant form offers; `agent` is left out on purpose. */
export const GRANT_KINDS: readonly SectorGrantKind[] = [
  "connection",
  "credential",
  "data_source",
  "database",
  "mail_connection",
  "runner",
  "runner_folder",
];

export const GRANT_MODES: readonly SectorGrantMode[] = ["read", "use", "write"];

/** A runner folder's id as the server takes it: the runner's id, a colon, the folder's path. */
export const folderId = (runnerId: string, path: string) => `${runnerId}:${path}`;

/** Whether a typed runner folder id has the `<runnerId>:<path>` shape. */
export const isFolderId = (id: string) => /^[^:\s]+:.+$/.test(id.trim());

export type Resource = { id: string; name: string };

/** A resource, and whether it can still be granted (a revoked one only names an old grant). */
type Known = Resource & { live: boolean };

export type Resources = {
  /** The resources of a kind to pick from; null when its list did not load, so it is typed by id. */
  options: (kind: SectorGrantKind) => Resource[] | null;
  /** A resource's name, or its id when it is not known. */
  name: (kind: SectorGrantKind, id: string) => string;
};

export function useResources(workspaceId: string, wanted: ReadonlySet<SectorGrantKind>): Resources {
  const args = { workspaceId };
  const on = (...kinds: SectorGrantKind[]) => ({ enabled: kinds.some((kind) => wanted.has(kind)) });
  const agents = useApiQuery("listAgents", args, on("agent"));
  const connections = useApiQuery("listConnectors", args, on("connection"));
  const custom = useApiQuery("getConnectorCustom", args, on("connection"));
  const credentials = useApiQuery("listCredentials", args, on("credential"));
  const bases = useApiQuery("listBases", args, on("database"));
  const dataSources = useApiQuery("listDatabases", args, on("data_source"));
  const mail = useApiQuery("listMailAccounts", args, on("mail_connection"));
  const runners = useApiQuery("listRunners", args, on("runner", "runner_folder"));

  const catalog = connections.data?.map((each) => ({
    id: each.id,
    name: each.label || each.connector,
    live: true,
  }));
  const customList = custom.data?.map((each) => ({
    id: each.id,
    name: each.label || each.serverUrl,
    live: true,
  }));
  const combinedConnectors = [...(catalog ?? []), ...(customList ?? [])];
  const connectorsReady =
    (catalog !== undefined && customList !== undefined) ||
    (((catalog !== undefined && custom.isError) || (customList !== undefined && connections.isError)) &&
      combinedConnectors.length > 0);

  const lists: Record<SectorGrantKind, Known[] | undefined> = {
    agent: agents.data?.map((agent) => ({ id: agent.id, name: agent.name, live: agent.archivedAt === null })),
    connection: connectorsReady ? combinedConnectors : undefined,
    credential: credentials.data?.map((each) => ({
      id: each.id,
      name: each.label,
      live: each.revokedAt === null,
    })),
    data_source: dataSources.data?.map((source) => ({ id: source.id, name: source.label, live: true })),
    database: bases.data?.map((base) => ({ id: base.id, name: base.title, live: true })),
    mail_connection: mail.data?.map((account) => ({
      id: account.id,
      name: account.label || account.address,
      live: true,
    })),
    runner: runners.data?.map((runner) => ({
      id: runner.id,
      name: runner.name,
      live: runner.revokedAt === null,
    })),
    runner_folder: runners.data?.flatMap((runner) =>
      runner.access.folders.map((folder) => ({
        id: folderId(runner.id, folder.path),
        name: `${runner.name}: ${folder.path}`,
        live: runner.revokedAt === null,
      })),
    ),
  };
  return {
    options: (kind) => {
      const list = lists[kind];
      return list === undefined
        ? null
        : list
            .filter((each) => each.live)
            .map(({ id, name }) => ({ id, name }))
            .sort((a, b) => a.name.localeCompare(b.name));
    },
    name: (kind, id) => lists[kind]?.find((each) => each.id === id)?.name ?? id,
  };
}
