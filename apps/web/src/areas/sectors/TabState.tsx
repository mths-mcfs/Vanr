// What the groups of a sector's page share: the sector's tile, links to its page and sub-views, and a list on
// its way, failed, refused or there. A refusal (403) says who may see the list instead of an error.
import { Button, Callout, Group, GroupLabel, Skeleton, Tile } from "@vanr/ui";
import { Layers } from "lucide-react";
import type { ComponentPropsWithoutRef, ReactElement, ReactNode } from "react";
import { AppLink } from "../../app/navigation.tsx";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { isForbidden } from "./access.ts";
import { toneOf } from "./shared.ts";

/** The sub-views of a sector's page, each opened from a row of the main view. */
export const SECTOR_VIEWS = ["budget", "people", "access", "settings", "chat"] as const;
export type SectorSubView = (typeof SECTOR_VIEWS)[number];

/** The sector's tile: its tone under the sector glyph. The contract gives a sector no icon of its own. */
export function SectorTile({ id }: { id: string }) {
  return <Tile tone={toneOf(id)} icon={Layers} />;
}

/**
 * A link to the sector's page, or to one of its sub-views. A Row passes its class and content in, so
 * everything else an anchor takes goes through.
 */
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

/** One sentence on the sheet in place of a group, under its label: an empty list, or one the person may not see. */
export function SheetNote({ label, children }: { label?: ReactNode; children: ReactNode }) {
  return (
    <>
      {label !== undefined && <GroupLabel>{label}</GroupLabel>}
      <p className="sector-note">{children}</p>
    </>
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
  /** The quiet label of the group the list fills. */
  label: ReactNode;
  /** What could not be loaded. */
  failed: string;
  /** What to say when the server refuses the person; left out, a refusal is an error like any other. */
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
  if (!query.isError) {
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
