// The wiki's Git sync, a dialog over the index for admins (`?view=git`): manual, ACL-bound and
// SSRF-guarded on the server. An identity row says where the wiki syncs to; once connected it carries
// a switch, and turning it off removes the repository. Then the settings as key-value rows, the last
// sync, and the actions. Before a repository is set, and while the settings are edited, a form in a
// group of its own takes the rows' place.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { WikiGitConfig, WikiGitSyncSummary } from "@vanr/contract";
import {
  Button,
  Callout,
  Dialog,
  DialogContent,
  Field,
  Group,
  GroupActions,
  Icon,
  IdentityRow,
  Input,
  Row,
  Switch,
  Tile,
  useToast,
} from "@vanr/ui";
import { GitBranch, RefreshCw } from "lucide-react";
import { Fragment, type ReactNode, useState } from "react";
import { ScreenError, ScreenLoading, useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useRelativeTime } from "../../../i18n/relative-time.tsx";
import { useWikiRefresh } from "../shared.tsx";

const FORM_ID = "wiki-git-form";

type Draft = { remoteUrl: string; branch: string; baseDir: string; username: string; token: string };

const draftOf = (cfg: WikiGitConfig): Draft => ({
  remoteUrl: cfg.remoteUrl ?? "",
  branch: cfg.branch || "main",
  baseDir: cfg.baseDir,
  username: cfg.username ?? "",
  token: "",
});

/** What the last sync did, in one sentence of counts. */
function useOutcome(): (summary: WikiGitSyncSummary) => ReactNode {
  const t = useMessages("wiki");
  return (summary) =>
    [
      t("git.stats.pushed", { count: summary.pushed }),
      t("git.stats.created", { count: summary.created }),
      t("git.stats.updated", { count: summary.updated }),
      summary.deleted > 0 && t("git.stats.deleted", { count: summary.deleted }),
      summary.skippedRestricted > 0 && t("git.stats.restricted", { count: summary.skippedRestricted }),
    ]
      .filter((part) => part !== false)
      .map((part, index) => (
        <Fragment key={part}>
          {index > 0 && ", "}
          <span>{part}</span>
        </Fragment>
      ));
}

export function GitSyncDialog({ workspaceId, onClose }: { workspaceId: string; onClose: () => void }) {
  const t = useMessages("wiki");
  const common = useMessages("common");
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="md" title={t("git.title")} closeLabel={common("action.close")}>
        <div className="wiki-git">
          <GitSync workspaceId={workspaceId} />
        </div>
      </DialogContent>
    </Dialog>
  );
}

function GitSync({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("wiki");
  const common = useMessages("common");
  const describe = useErrorMessage("wiki");
  const toast = useToast();
  const when = useRelativeTime();
  const outcome = useOutcome();
  const refreshWiki = useWikiRefresh(workspaceId);

  const configQuery = useApiQuery("getWikiGitConfig", { workspaceId }, { refetchOnMount: "always" });
  /** The settings being written, or null while they are only shown. */
  const [draft, setDraft] = useState<Draft | null>(null);

  const save = useApiMutation("setWikiGitConfig", {
    invalidates: () => [{ method: "getWikiGitConfig", args: { workspaceId } }],
    onSuccess: () => {
      setDraft(null);
      toast.push({ tone: "success", title: t("git.savedToast") });
    },
  });
  const remove = useApiMutation("deleteWikiGitConfig", {
    invalidates: () => [{ method: "getWikiGitConfig", args: { workspaceId } }],
    onSuccess: () => {
      setDraft(null);
      toast.push({ tone: "info", title: t("git.removedToast") });
    },
  });
  const sync = useApiMutation("syncWikiGit", {
    invalidates: () => [{ method: "getWikiGitConfig", args: { workspaceId } }],
    onSuccess: async (result) => {
      await refreshWiki();
      toast.push({
        tone: result.summary.status === "conflict" ? "warning" : "success",
        title:
          result.summary.status === "conflict"
            ? t("git.syncConflictToast", { count: result.summary.conflicts.length })
            : t("git.syncDoneToast"),
      });
    },
  });

  if (configQuery.isPending) return <ScreenLoading />;
  const cfg = configQuery.data;
  if (configQuery.isError || cfg === undefined)
    return (
      <ScreenError
        title={t("git.loadFailed")}
        error={configQuery.error}
        onRetry={() => void configQuery.refetch()}
        namespace="wiki"
      />
    );
  // With no repository yet, the form is all there is to do.
  const form = draft ?? (cfg.configured ? null : draftOf(cfg));
  const edit = (field: keyof Draft) => (event: React.ChangeEvent<HTMLInputElement>) => {
    const value = event.target.value;
    setDraft((before) => ({ ...(before ?? draftOf(cfg)), [field]: value }));
  };

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (form === null || form.remoteUrl.trim() === "") return;
    save.mutate({
      workspaceId,
      body: {
        remoteUrl: form.remoteUrl.trim(),
        branch: form.branch.trim() || "main",
        baseDir: form.baseDir.trim(),
        username: form.username.trim() === "" ? null : form.username.trim(),
        ...(form.token !== "" && { token: form.token }),
      },
    });
  };
  const failure = save.error ?? remove.error ?? sync.error;
  const last = cfg.lastSync;

  return (
    <>
      {failure !== null && (
        <Callout tone="danger" role="alert">
          {describe(failure)}
        </Callout>
      )}
      {cfg.lastError !== null && !sync.isError && (
        <Callout tone="danger" role="alert" title={t("git.lastErrorTitle")}>
          {cfg.lastError}
        </Callout>
      )}
      <Group>
        <IdentityRow
          tile={<Tile icon={GitBranch} className="wiki-git__tile" />}
          name={cfg.configured && cfg.remoteUrl !== null ? cfg.remoteUrl : t("git.notConnected")}
          nameAs="h3"
          description={cfg.configured ? t("git.branchOf", { branch: cfg.branch || "main" }) : t("git.lead")}
          trailing={
            cfg.configured ? (
              <Switch
                label={t("git.switch")}
                labelPosition="start"
                checked
                disabled={remove.isPending}
                onCheckedChange={(on) => {
                  if (!on) remove.mutate({ workspaceId });
                }}
              />
            ) : null
          }
        />
        {form === null && (
          <>
            <Row kind="property" title={t("git.folder")} value={cfg.baseDir || t("git.repoRoot")} />
            <Row kind="property" title={t("git.username")} value={cfg.username ?? t("git.none")} />
            <Row
              kind="property"
              title={t("git.token")}
              value={
                cfg.hasToken ? t("git.tokenSaved", { preview: cfg.tokenPreview ?? "••••" }) : t("git.none")
              }
            />
            <Row
              kind="property"
              title={t("git.lastRun")}
              value={
                last === null
                  ? t("git.never")
                  : last.commitSha !== null
                    ? t("git.lastCommit", { sha: last.commitSha.slice(0, 8), when: when(last.at) })
                    : when(last.at)
              }
            />
            {last !== null && <Row kind="property" title={t("git.result")} value={outcome(last)} />}
            <GroupActions>
              <Button variant="quiet" onClick={() => setDraft(draftOf(cfg))}>
                {t("git.edit")}
              </Button>
              <Button
                variant="primary"
                icon={<Icon icon={RefreshCw} />}
                loading={sync.isPending}
                onClick={() => sync.mutate({ workspaceId, body: { direction: "both" } })}
              >
                {t("git.syncNow")}
              </Button>
            </GroupActions>
          </>
        )}
      </Group>

      {form !== null && (
        <Group label={t("git.settings")}>
          <form id={FORM_ID} className="wiki-git__form" onSubmit={submit}>
            <Field label={t("git.remoteUrl")} hint={t("git.remoteUrlHint")}>
              <Input
                type="url"
                value={form.remoteUrl}
                maxLength={1000}
                placeholder="https://github.com/org/wiki.git"
                onChange={edit("remoteUrl")}
              />
            </Field>
            <div className="wiki-git__pair">
              <Field label={t("git.branch")}>
                <Input value={form.branch} maxLength={120} placeholder="main" onChange={edit("branch")} />
              </Field>
              <Field label={t("git.baseDir")}>
                <Input
                  value={form.baseDir}
                  maxLength={160}
                  placeholder="docs/wiki"
                  onChange={edit("baseDir")}
                />
              </Field>
            </div>
            <div className="wiki-git__pair">
              <Field label={t("git.username")}>
                <Input
                  value={form.username}
                  maxLength={120}
                  autoComplete="off"
                  placeholder="x-access-token"
                  onChange={edit("username")}
                />
              </Field>
              <Field
                label={t("git.token")}
                hint={
                  cfg.hasToken
                    ? t("git.tokenStored", { preview: cfg.tokenPreview ?? "••••" })
                    : t("git.tokenHint")
                }
              >
                <Input
                  type="password"
                  value={form.token}
                  maxLength={2000}
                  autoComplete="new-password"
                  placeholder={cfg.hasToken ? "••••••••" : ""}
                  onChange={edit("token")}
                />
              </Field>
            </div>
          </form>
          <GroupActions>
            {cfg.configured && (
              <Button variant="quiet" onClick={() => setDraft(null)}>
                {common("action.cancel")}
              </Button>
            )}
            <Button
              type="submit"
              form={FORM_ID}
              variant="primary"
              loading={save.isPending}
              disabled={form.remoteUrl.trim() === ""}
            >
              {t("git.save")}
            </Button>
          </GroupActions>
        </Group>
      )}

      {form === null && last !== null && last.conflicts.length > 0 && (
        <Group label={t("git.conflictsTitle", { count: last.conflicts.length })}>
          {last.conflicts.map((conflict) => (
            <Row
              key={`${conflict.kind}:${conflict.path}`}
              title={conflict.path}
              detail={`${t(`git.conflict.${conflict.kind}`)}${conflict.detail ? ` (${conflict.detail})` : ""}`}
              className="wiki-git__conflict"
            />
          ))}
        </Group>
      )}
    </>
  );
}
