import "./readiness.css";
import { useApiQuery } from "@vanr/client/react";
import { can } from "@vanr/contract";
import { Callout } from "@vanr/ui";
import { AppLink } from "../../app/navigation.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { useSession } from "../../session/react.tsx";

function useReadiness(workspaceId: string) {
  const { me } = useSession();
  const role = me?.workspaces.find((workspace) => workspace.id === workspaceId)?.role ?? "member";
  const query = useApiQuery("getWorkspaceReadiness", { workspaceId });
  return { role, data: query.isSuccess ? query.data : undefined };
}

export function MailProviderNotice({ workspaceId, className }: { workspaceId: string; className?: string }) {
  const t = useMessages("shell");
  const { role, data } = useReadiness(workspaceId);
  if (!can(role, "configure") || data?.mailProvider !== "file") return null;
  return (
    <Callout tone="warning" role="status" className={className} title={t("readiness.mail.file.title")}>
      {t("readiness.mail.file.body")}
    </Callout>
  );
}

export function OperationalReadinessStrip({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("shell");
  const { role, data } = useReadiness(workspaceId);
  if (!data) return null;
  const needsAi = !data.aiReady || !data.principalModelCompatible;
  const showFileMail = can(role, "configure") && data.mailProvider === "file";
  if (!needsAi && !showFileMail) return null;
  const canManageCredentials = can(role, "manage_credentials");
  const issue =
    data.issue ?? (data.principalModelCompatible ? "no_credential" : "incompatible_principal_model");
  const effectiveIssue = issue === "no_primary_credential" && !canManageCredentials ? "no_credential" : issue;
  const copy =
    effectiveIssue === "no_primary_credential"
      ? {
          title: t("readiness.ai.no_primary_credential.title"),
          body: t("readiness.ai.no_primary_credential.admin"),
        }
      : effectiveIssue === "incompatible_principal_model"
        ? {
            title: t("readiness.ai.incompatible_principal_model.title"),
            body: t(
              canManageCredentials
                ? "readiness.ai.incompatible_principal_model.admin"
                : "readiness.ai.incompatible_principal_model.member",
            ),
          }
        : {
            title: t("readiness.ai.no_credential.title"),
            body: t(
              canManageCredentials ? "readiness.ai.no_credential.admin" : "readiness.ai.no_credential.member",
            ),
          };
  return (
    <aside className="readiness-strip" aria-label={t("readiness.label")}>
      {needsAi && (
        <Callout
          tone="warning"
          role="status"
          title={copy.title}
          actions={
            canManageCredentials ? (
              <AppLink
                route="settings"
                params={{ workspaceId, section: "providers" }}
                className="readiness-strip__link"
              >
                {t("readiness.ai.action")}
              </AppLink>
            ) : undefined
          }
        >
          {copy.body}
        </Callout>
      )}
      {showFileMail && (
        <Callout tone="warning" role="status" title={t("readiness.mail.file.title")}>
          {t("readiness.mail.file.body")}
        </Callout>
      )}
    </aside>
  );
}
