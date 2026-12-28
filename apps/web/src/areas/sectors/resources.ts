import { useApiQuery } from "@vanr/client/react";
import type { SectorGrantKind, SectorGrantMode } from "@vanr/contract";

export const GRANT_KINDS: readonly SectorGrantKind[] = [
  "connection",
  "credential",
  "data_source",
  "database",
  "mail_connection",
  "runner",
  "runner_folder",
  "plugin",
];

export const GRANT_MODES: readonly SectorGrantMode[] = ["read", "use", "write"];

export const folderId = (runnerId: string, path: string) => `${runnerId}:${path}`;

export const isFolderId = (id: string) => /^[^:\s]+:.+$/.test(id.trim());

export type Resource = { id: string; name: string };

type Known = Resource & { live: boolean };

export type Resources = {
  options: (kind: SectorGrantKind) => Resource[] | null;
  name: (kind: SectorGrantKind, id: string) => string;
};

export function useResources(workspaceId: string, wanted: ReadonlySet<SectorGrantKind>): Resources {
  const args = { workspaceId };
  const on = (...kinds: SectorGrantKind[]) => ({ enabled: kinds.some((kind) => wanted.has(kind)) });
  const connections = useApiQuery("listConnectors", args, on("connection"));
  const custom = useApiQuery("getConnectorCustom", args, on("connection"));
  const credentials = useApiQuery("listCredentials", args, on("credential"));
  const bases = useApiQuery("listBases", args, on("database"));
  const dataSources = useApiQuery("listDatabases", args, on("data_source"));
  const mail = useApiQuery("listMailAccounts", args, on("mail_connection"));
  const runners = useApiQuery("listRunners", args, on("runner", "runner_folder"));
  const plugins = useApiQuery("listPlugins", args, on("plugin"));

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
    plugin: plugins.data?.map((plugin) => ({
      id: plugin.id,
      name: plugin.name,
      live: plugin.status === "active",
    })),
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
