import { isApiError } from "@vanr/client";
import { Button, ErrorState, Skeleton } from "@vanr/ui";
import { createContext, type ReactNode, useContext, useEffect, useMemo } from "react";
import type { Namespace } from "../i18n/catalogs.ts";
import { useLookup, useMessages } from "../i18n/react.tsx";

const PRODUCT = "Vanr";

type TitleScope = { scope?: string };
const TitleScopeContext = createContext<TitleScope>({});

export function TitleScopeProvider({ scope, children }: Required<TitleScope> & { children: ReactNode }) {
  const value = useMemo(() => ({ scope }), [scope]);
  return <TitleScopeContext.Provider value={value}>{children}</TitleScopeContext.Provider>;
}

export function useDocumentTitle(title: string | undefined): void {
  const { scope } = useContext(TitleScopeContext);
  useEffect(() => {
    const parts = [title, scope, PRODUCT].filter((part) => part !== undefined && part !== "");
    document.title = parts.join(" | ");
  }, [title, scope]);
}

/** Resolves error text: area error.<code> -> errors.<code> -> client code -> server message. */
export function useErrorMessage(namespace?: Namespace): (error: unknown) => string {
  const own = useLookup(namespace ?? "errors");
  const shared = useLookup("errors");
  return (cause) => {
    if (!isApiError(cause)) return shared("fallback") ?? "";
    const fromArea = namespace === undefined ? undefined : own(`error.${cause.rawCode}`);
    return (
      fromArea ??
      shared(cause.rawCode) ??
      shared(cause.code) ??
      (cause.message !== "" ? cause.message : shared("fallback")) ??
      ""
    );
  };
}

export function ScreenLoading() {
  const t = useMessages("common");
  return (
    <div className="page" aria-busy="true">
      <span className="vr-visually-hidden" role="status">
        {t("state.loading")}
      </span>
      <div className="page__loading">
        <Skeleton shape="block" />
        <Skeleton />
        <Skeleton />
      </div>
    </div>
  );
}

export function ScreenError({
  title,
  error,
  onRetry,
  namespace,
}: {
  title?: string;
  error: unknown;
  onRetry?: () => void;
  namespace?: Namespace;
}) {
  const t = useMessages("common");
  const describe = useErrorMessage(namespace);
  return (
    <div className="page">
      <ErrorState
        title={title ?? t("screen.failed")}
        description={describe(error)}
        {...(onRetry !== undefined && { action: <Button onClick={onRetry}>{t("action.retry")}</Button> })}
      />
    </div>
  );
}
