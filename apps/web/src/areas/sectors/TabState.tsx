// A tab's list on its way, failed, or there. A refusal (403) says who may see it instead of an error.
import type { UseQueryResult } from "@tanstack/react-query";
import { Button, Callout, Skeleton } from "@vanr/ui";
import type { ReactNode } from "react";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { isForbidden } from "./access.ts";

export function TabState<T>({
  query,
  failed,
  forbidden,
  children,
}: {
  query: Pick<UseQueryResult<T>, "data" | "error" | "isError" | "refetch">;
  /** What could not be loaded. */
  failed: string;
  /** What to say when the server refuses the person; left out, a refusal is an error like any other. */
  forbidden?: string;
  children: (data: T) => ReactNode;
}) {
  const common = useMessages("common");
  const describe = useErrorMessage("sectors");
  if (query.data !== undefined) return children(query.data);
  if (!query.isError) {
    return (
      <div className="sector-tab__loading" aria-busy="true">
        <span className="vr-visually-hidden" role="status">
          {common("state.loading")}
        </span>
        <Skeleton />
        <Skeleton />
      </div>
    );
  }
  if (forbidden !== undefined && isForbidden(query.error)) return <Callout tone="info">{forbidden}</Callout>;
  return (
    <Callout
      tone="danger"
      title={failed}
      actions={<Button onClick={() => void query.refetch()}>{common("action.retry")}</Button>}
    >
      {describe(query.error)}
    </Callout>
  );
}
