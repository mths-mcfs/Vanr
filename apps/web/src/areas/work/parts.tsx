import { Button, Chip, ErrorState, Skeleton, StatusBadge, type WorkStatus } from "@vanr/ui";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";

export function Standing({ badge, label }: { badge: WorkStatus | undefined; label: string }) {
  return badge === undefined ? (
    <Chip className="work-pill">{label}</Chip>
  ) : (
    <StatusBadge status={badge} label={label} />
  );
}

export function PartLoading() {
  const common = useMessages("common");
  return (
    <div className="page__loading" aria-busy="true">
      <span className="vr-visually-hidden" role="status">
        {common("state.loading")}
      </span>
      <Skeleton shape="block" />
      <Skeleton />
    </div>
  );
}

export function PartError({ title, error, onRetry }: { title: string; error: unknown; onRetry: () => void }) {
  const common = useMessages("common");
  const describe = useErrorMessage("work");
  return (
    <ErrorState
      title={title}
      description={describe(error)}
      action={<Button onClick={onRetry}>{common("action.retry")}</Button>}
    />
  );
}
