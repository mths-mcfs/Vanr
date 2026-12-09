// What every settings section of the shell shares: the caller's role in the open workspace, the
// workspace's mark for the identity row, the dialog a key-value row opens to edit its value, the
// section's own loading and failed states (a section sits inside the settings page, so it does not
// draw a page of its own), and the confirmation a change leaves behind.
import { can, type Role } from "@vanr/contract";
import { Button, Callout, Dialog, DialogContent, ErrorState, Skeleton, Tile, useToast } from "@vanr/ui";
import { type FormEvent, type ReactNode, useId } from "react";
import { useRouteParams } from "../../../app/navigation.tsx";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useSession } from "../../../session/react.tsx";

export type Permission = Parameters<typeof can>[1];

/** The open workspace and what the signed-in person may do in it. The server decides; this hides controls. */
export function useWorkspaceAccess(): {
  workspaceId: string;
  role: Role;
  may: (permission: Permission) => boolean;
} {
  const { workspaceId } = useRouteParams("settings");
  const { me } = useSession();
  const role = me?.workspaces.find((workspace) => workspace.id === workspaceId)?.role ?? "member";
  return { workspaceId, role, may: (permission) => can(role, permission) };
}

/** The open workspace's name and logo, as the session knows them. */
export function useWorkspaceSummary(): { name: string; logo: string | null } {
  const { workspaceId } = useRouteParams("settings");
  const { me } = useSession();
  const workspace = me?.workspaces.find((candidate) => candidate.id === workspaceId);
  return { name: workspace?.name ?? "", logo: workspace?.logo ?? null };
}

/** The workspace's mark for an identity row: its logo, or its initial on the inverse fill. */
export function WorkspaceTile({ name, logo }: { name: string; logo: string | null }) {
  return (
    <Tile className="settings-mark">
      {logo !== null ? (
        <img className="settings-mark__logo" src={logo} alt="" />
      ) : (
        <span className="settings-mark__initial">{name.trim().charAt(0).toUpperCase()}</span>
      )}
    </Tile>
  );
}

/**
 * The editor a key-value row opens: a small form in a dialog, with Cancel and Save. Save is the
 * form's submit, so Enter in a field saves too. Without `onSubmit` the dialog only shows the value
 * (someone who may read it but not change it) and offers Close.
 */
export function EditDialog({
  open,
  onOpenChange,
  title,
  description,
  onSubmit,
  saving = false,
  invalid = false,
  error,
  size = "sm",
  footer,
  formLabel,
  submitLabel,
  after,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: ReactNode;
  onSubmit?: () => void;
  saving?: boolean;
  invalid?: boolean;
  /** Why the last save failed: title and words. */
  error?: { title: string; body: ReactNode } | undefined;
  size?: "sm" | "md" | "lg";
  /** Buttons before Save, such as a test. */
  footer?: ReactNode;
  /** Names the form, where something needs to find it by name; the dialog's title names the rest. */
  formLabel?: string;
  /** The submit button's words: Save by default. */
  submitLabel?: string;
  /** Under the form, inside the dialog: what the last submit gave back. */
  after?: ReactNode;
  children: ReactNode;
}) {
  const t = useMessages("settings");
  const common = useMessages("common");
  const formId = useId();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!invalid && !saving) onSubmit?.();
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={title}
        description={description}
        closeLabel={common("action.close")}
        size={size}
        footer={
          onSubmit === undefined ? (
            <Button variant="quiet" onClick={() => onOpenChange(false)}>
              {common("action.close")}
            </Button>
          ) : (
            <>
              <Button variant="quiet" onClick={() => onOpenChange(false)}>
                {common("action.cancel")}
              </Button>
              {footer}
              <Button type="submit" form={formId} variant="primary" loading={saving} disabled={invalid}>
                {submitLabel ?? t("action.save")}
              </Button>
            </>
          )
        }
      >
        <form id={formId} className="settings-editor" onSubmit={submit} aria-label={formLabel} noValidate>
          {children}
          {error !== undefined && (
            <Callout tone="danger" role="alert" title={error.title}>
              {error.body}
            </Callout>
          )}
        </form>
        {after}
      </DialogContent>
    </Dialog>
  );
}

export function SectionLoading() {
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

export function SectionError({
  title,
  error,
  onRetry,
}: {
  title: string;
  error: unknown;
  onRetry: () => void;
}) {
  const common = useMessages("common");
  const describe = useErrorMessage("settings");
  return (
    <ErrorState
      title={title}
      description={describe(error)}
      action={<Button onClick={onRetry}>{common("action.retry")}</Button>}
    />
  );
}

/** Says a change went through, or why it did not, in a toast. */
export function useOutcome(namespace: "settings" | "inbox" = "settings") {
  const toast = useToast();
  const describe = useErrorMessage(namespace);
  return {
    done: (title: string) => toast.push({ tone: "success", title }),
    failed: (error: unknown) => toast.push({ tone: "danger", title: describe(error) }),
  };
}

/** Whether a time zone name is one the browser (and so the server's runtime) knows. */
export function isTimeZone(name: string): boolean {
  if (name.trim() === "") return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** The time zones to suggest while typing one. */
export function timeZones(): readonly string[] {
  return typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
}
