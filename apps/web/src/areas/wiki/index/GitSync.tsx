// Workspace admin-only dialog for manual, ACL-bound, SSRF-guarded Wiki Git sync.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { WikiGitConfig, WikiGitSyncSummary } from "@vanr/contract";
import { Button, Callout, Chip, Dialog, DialogContent, Field, Icon, Input, useToast } from "@vanr/ui";
import { GitBranch, RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { ScreenError, ScreenLoading, useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useRelativeTime } from "../../../i18n/relative-time.tsx";
import { useWikiRefresh } from "../shared.tsx";

function SyncSummaryBox({ summary }: { summary: WikiGitSyncSummary }) {
  const t = useMessages("wiki");
  const when = useRelativeTime();
  return (
    <div className="wiki-git__summary">
      <div className="wiki-git__stats">
        <Chip>{t("git.stats.pushed", { count: summary.pushed })}</Chip>
        <Chip>{t("git.stats.created", { count: summary.created })}</Chip>
        <Chip>{t("git.stats.updated", { count: summary.updated })}</Chip>
        {summary.deleted > 0 && <Chip>{t("git.stats.deleted", { count: summary.deleted })}</Chip>}
        {summary.skippedRestricted > 0 && (
          <Chip>{t("git.stats.restricted", { count: summary.skippedRestricted })}</Chip>
        )}
      </div>
      <p className="page__muted">
        {summary.commitSha !== null
          ? t("git.lastCommit", { sha: summary.commitSha.slice(0, 8), when: when(summary.at) })
          : t("git.lastSync", { when: when(summary.at) })}
      </p>
      {summary.conflicts.length > 0 && (
        <Callout
          tone="warning"
          role="alert"
          title={t("git.conflictsTitle", { count: summary.conflicts.length })}
        >
          <ul className="wiki-git__conflicts">
            {summary.conflicts.map((conflict) => (
              <li key={`${conflict.kind}:${conflict.path}`}>
                <strong>{conflict.path}</strong> — {t(`git.conflict.${conflict.kind}`)}
                {conflict.detail ? ` (${conflict.detail})` : ""}
              </li>
            ))}
          </ul>
        </Callout>
      )}
    </div>
  );
}

export function GitSyncDialog({ workspaceId, onClose }: { workspaceId: string; onClose: () => void }) {
  const t = useMessages("wiki");
  const common = useMessages("common");
  const describe = useErrorMessage("wiki");
  const toast = useToast();
  const refreshWiki = useWikiRefresh(workspaceId);

  const configQuery = useApiQuery("getWikiGitConfig", { workspaceId }, { refetchOnMount: "always" });
  const [remoteUrl, setRemoteUrl] = useState("");
  const [branch, setBranch] = useState("main");
  const [baseDir, setBaseDir] = useState("");
  const [username, setUsername] = useState("");
  const [token, setToken] = useState("");
  const [hydrated, setHydrated] = useState(false);

  const hydrate = useCallback((cfg: WikiGitConfig) => {
    setRemoteUrl(cfg.remoteUrl ?? "");
    setBranch(cfg.branch || "main");
    setBaseDir(cfg.baseDir);
    setUsername(cfg.username ?? "");
    setToken("");
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!hydrated && configQuery.data !== undefined) {
      hydrate(configQuery.data);
    }
  }, [hydrated, configQuery.data, hydrate]);

  const save = useApiMutation("setWikiGitConfig", {
    invalidates: () => [{ method: "getWikiGitConfig", args: { workspaceId } }],
    onSuccess: (saved) => {
      hydrate(saved);
      toast.push({ tone: "success", title: t("git.savedToast") });
    },
  });

  const remove = useApiMutation("deleteWikiGitConfig", {
    invalidates: () => [{ method: "getWikiGitConfig", args: { workspaceId } }],
    onSuccess: () => {
      setRemoteUrl("");
      setBranch("main");
      setBaseDir("");
      setUsername("");
      setToken("");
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

  const cfg = configQuery.data;

  const handleSave = (event: React.FormEvent) => {
    event.preventDefault();
    if (remoteUrl.trim() === "") return;
    save.mutate({
      workspaceId,
      body: {
        remoteUrl: remoteUrl.trim(),
        branch: branch.trim() || "main",
        baseDir: baseDir.trim(),
        username: username.trim() === "" ? null : username.trim(),
        ...(token !== "" && { token }),
      },
    });
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="md" title={t("git.title")} closeLabel={common("action.close")}>
        {configQuery.isPending ? (
          <ScreenLoading />
        ) : configQuery.isError || cfg === undefined ? (
          <ScreenError
            title={t("git.loadFailed")}
            error={configQuery.error}
            onRetry={() => void configQuery.refetch()}
            namespace="wiki"
          />
        ) : (
          <div className="wiki-git">
            <p className="page__muted">{t("git.lead")}</p>
            {(save.isError || remove.isError || sync.isError) && (
              <Callout tone="danger" role="alert">
                {describe(save.error ?? remove.error ?? sync.error)}
              </Callout>
            )}
            {cfg.lastError !== null && !sync.isError && (
              <Callout tone="danger" role="alert" title={t("git.lastErrorTitle")}>
                {cfg.lastError}
              </Callout>
            )}
            <form className="wiki-form" onSubmit={handleSave}>
              <Field label={t("git.remoteUrl")} hint={t("git.remoteUrlHint")}>
                <Input
                  id="wiki-git-url"
                  type="url"
                  value={remoteUrl}
                  maxLength={1000}
                  placeholder="https://github.com/org/wiki.git"
                  onChange={(event) => setRemoteUrl(event.target.value)}
                />
              </Field>
              <div className="wiki-git__row">
                <Field label={t("git.branch")}>
                  <Input
                    id="wiki-git-branch"
                    value={branch}
                    maxLength={120}
                    placeholder="main"
                    onChange={(event) => setBranch(event.target.value)}
                  />
                </Field>
                <Field label={t("git.baseDir")}>
                  <Input
                    id="wiki-git-dir"
                    value={baseDir}
                    maxLength={160}
                    placeholder="docs/wiki"
                    onChange={(event) => setBaseDir(event.target.value)}
                  />
                </Field>
              </div>
              <div className="wiki-git__row">
                <Field label={t("git.username")}>
                  <Input
                    id="wiki-git-user"
                    value={username}
                    maxLength={120}
                    autoComplete="off"
                    placeholder="x-access-token"
                    onChange={(event) => setUsername(event.target.value)}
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
                    id="wiki-git-token"
                    type="password"
                    value={token}
                    maxLength={2000}
                    autoComplete="new-password"
                    placeholder={cfg.hasToken ? "••••••••" : ""}
                    onChange={(event) => setToken(event.target.value)}
                  />
                </Field>
              </div>
              <div className="wiki-git__actions">
                <Button
                  type="submit"
                  variant="primary"
                  icon={<Icon icon={GitBranch} />}
                  loading={save.isPending}
                  disabled={remoteUrl.trim() === ""}
                >
                  {t("git.save")}
                </Button>
                {cfg.configured && (
                  <>
                    <Button
                      type="button"
                      icon={<Icon icon={RefreshCw} />}
                      loading={sync.isPending}
                      onClick={() => sync.mutate({ workspaceId, body: { direction: "both" } })}
                    >
                      {t("git.syncNow")}
                    </Button>
                    <Button
                      type="button"
                      variant="danger"
                      icon={<Icon icon={Trash2} />}
                      loading={remove.isPending}
                      onClick={() => remove.mutate({ workspaceId })}
                    >
                      {t("git.disconnect")}
                    </Button>
                  </>
                )}
              </div>
            </form>
            {cfg.lastSync !== null && <SyncSummaryBox summary={cfg.lastSync} />}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
