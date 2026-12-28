import { Outlet, useRouter } from "@tanstack/react-router";
import { Button, ErrorState, Spinner } from "@vanr/ui";
import { Suspense } from "react";
import { Frame } from "../frame/Frame.tsx";
import { useMessages } from "../i18n/react.tsx";
import { AppLink } from "./navigation.tsx";
import { StandalonePage } from "./Standalone.tsx";
import { useErrorMessage } from "./screens.tsx";

export { Frame };

export function Pending() {
  const t = useMessages("common");
  return (
    <div className="page" aria-busy="true">
      <Spinner size="lg" label={t("state.loading")} />
    </div>
  );
}

export function Root() {
  return (
    <Suspense fallback={<Pending />}>
      <Outlet />
    </Suspense>
  );
}

export function RouteFailed({ error, reset }: { error: unknown; reset: () => void }) {
  const t = useMessages("common");
  const describe = useErrorMessage();
  const router = useRouter();
  return (
    <div className="page">
      <ErrorState
        title={t("screen.broken")}
        description={describe(error)}
        action={
          <Button
            onClick={() => {
              reset();
              void router.invalidate();
            }}
          >
            {t("action.retry")}
          </Button>
        }
      />
    </div>
  );
}

export function NotFound() {
  const t = useMessages("shell");
  return (
    <StandalonePage title={t("notFound.title")} why={t("notFound.body")}>
      <p>
        <AppLink className="app-link" route="root" params={{}}>
          {t("notFound.action")}
        </AppLink>
      </p>
    </StandalonePage>
  );
}
