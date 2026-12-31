import { Button, Callout, Group, GroupLabel, Skeleton, Tile } from "@vanr/ui";
import { Layers } from "lucide-react";
import type { ComponentPropsWithoutRef, ReactElement, ReactNode } from "react";
import { AppLink } from "../../app/navigation.tsx";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { isForbidden } from "./access.ts";
import { toneOf } from "./shared.ts";

export const SECTOR_VIEWS = ["budget", "people", "access", "settings"] as const;
export type SectorSubView = (typeof SECTOR_VIEWS)[number];

export function SectorTile({ id }: { id: string }) {
  return <Tile tone={toneOf(id)} icon={Layers} />;
}

export function SectorLink({
  workspaceId,
  sectorId,
  view,
  ...props
}: Omit<ComponentPropsWithoutRef<"a">, "href"> & {
  workspaceId: string;
  sectorId: string;
  view?: SectorSubView;
}): ReactElement {
  return (
    <AppLink
      {...props}
      route="sector"
      params={{ workspaceId, sectorId }}
      search={view === undefined ? {} : { view }}
    />
  );
}

export function SheetNote({ label, children }: { label?: ReactNode; children: ReactNode }) {
  return (
    <>
      {label !== undefined && <GroupLabel>{label}</GroupLabel>}
      <p className="sector-note">{children}</p>
    </>
  );
}

export function TabLoading({ label }: { label: ReactNode }) {
  const common = useMessages("common");
  return (
    <Group label={label} list={false} aria-busy="true">
      <div className="sector-loading">
        <span className="vr-visually-hidden" role="status">
          {common("state.loading")}
        </span>
        <Skeleton />
        <Skeleton />
      </div>
    </Group>
  );
}

export function TabState<T>({
  query,
  label,
  failed,
  forbidden,
  children,
}: {
  query: { data: T | undefined; error: unknown; isError: boolean; refetch: () => unknown };
  label: ReactNode;
  failed: string;
  forbidden?: string;
  children: (data: T) => ReactNode;
}) {
  const common = useMessages("common");
  const describe = useErrorMessage("sectors");
  // A refusal wins over the list read before it: a person who just left the sector no longer sees it.
  if (forbidden !== undefined && query.isError && isForbidden(query.error)) {
    return <SheetNote label={label}>{forbidden}</SheetNote>;
  }
  if (query.data !== undefined) return children(query.data);
  if (!query.isError) return <TabLoading label={label} />;
  return (
    <>
      <GroupLabel>{label}</GroupLabel>
      <Callout
        tone="danger"
        title={failed}
        actions={<Button onClick={() => void query.refetch()}>{common("action.retry")}</Button>}
      >
        {describe(query.error)}
      </Callout>
    </>
  );
}
