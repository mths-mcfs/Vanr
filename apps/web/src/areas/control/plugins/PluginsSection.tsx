import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type {
  PluginCatalogEntry,
  PluginInstallation,
  PluginManifest,
  PluginManifestProcessTemplate,
  PluginScope,
  PluginToolInvokeResult,
} from "@vanr/contract";
import { parsePluginCard } from "@vanr/engine/plugin-card";
import {
  Button,
  Callout,
  ConfirmDialog,
  Dialog,
  DialogContent,
  Field,
  Group,
  GroupActions,
  Icon,
  IdentityRow,
  Input,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Row,
  Select,
  SelectItem,
  Textarea,
  useToast,
} from "@vanr/ui";
import { Activity, Ellipsis, ExternalLink, KeyRound, Play, Puzzle, Send, Users } from "lucide-react";
import { type FormEvent, useMemo, useState } from "react";
import { AppLink, useRouteParams } from "../../../app/navigation.tsx";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { PluginCardView } from "../../chat/ToolCards.tsx";
import { toPluginCardData } from "../../chat/tool-cards.ts";
import { Block, MarkTile, PartError, PartLoading, SECRET, useLatch } from "../connections/shared.tsx";

function iconFor(slug: string) {
  if (slug === "workspace-pulse") return Activity;
  if (slug === "crm-sync-pack") return Users;
  if (slug === "telegram-desk-bridge") return Send;
  return Puzzle;
}

export function PluginsSection() {
  const { workspaceId } = useRouteParams("settings");
  const t = useMessages("control");
  const common = useMessages("common");
  const describe = useErrorMessage("control");
  const toast = useToast();
  const latch = useLatch();

  const installedQuery = useApiQuery("listPlugins", { workspaceId });
  const catalogQuery = useApiQuery("getPluginCatalog", {});
  const installMut = useApiMutation("installPlugin", {
    invalidates: () => [{ method: "listPlugins", args: { workspaceId } }],
  });
  const updateMut = useApiMutation("updatePlugin", {
    invalidates: () => [{ method: "listPlugins", args: { workspaceId } }],
  });
  const uninstallMut = useApiMutation("uninstallPlugin", {
    invalidates: () => [{ method: "listPlugins", args: { workspaceId } }],
  });

  const [manualOpen, setManualOpen] = useState(false);
  const [pendingCatalog, setPendingCatalog] = useState<PluginCatalogEntry | null>(null);
  const [managingId, setManagingId] = useState<string | null>(null);
  const [removing, setRemoving] = useState<PluginInstallation | null>(null);
  const [installingSlug, setInstallingSlug] = useState<string | null>(null);

  const installed = installedQuery.data ?? [];
  const installedSlugs = useMemo(() => new Set(installed.map((item) => item.slug)), [installed]);
  const managing = useMemo(
    () => (managingId ? (installed.find((item) => item.id === managingId) ?? null) : null),
    [installed, managingId],
  );

  const installFromCatalog = (entry: PluginCatalogEntry, grantedScopes: PluginScope[]) => {
    latch(async () => {
      setInstallingSlug(entry.slug);
      try {
        await installMut.mutateAsync({
          workspaceId,
          body: { catalogSlug: entry.slug, grantedScopes },
        });
        setPendingCatalog(null);
        toast.push({ tone: "success", title: t("plugins.installedToast", { name: entry.name }) });
      } catch (err) {
        toast.push({ tone: "danger", title: describe(err) });
      } finally {
        setInstallingSlug(null);
      }
    });
  };

  const toggleStatus = (plugin: PluginInstallation) => {
    const nextStatus = plugin.status === "active" ? "paused" : "active";
    latch(async () => {
      try {
        await updateMut.mutateAsync({
          workspaceId,
          pluginId: plugin.id,
          body: { status: nextStatus },
        });
        toast.push({
          tone: "success",
          title:
            nextStatus === "paused"
              ? t("plugins.pausedToast", { name: plugin.name })
              : t("plugins.resumedToast", { name: plugin.name }),
        });
      } catch (err) {
        toast.push({ tone: "danger", title: describe(err) });
      }
    });
  };

  const confirmUninstall = () => {
    if (removing === null) return;
    const target = removing;
    latch(async () => {
      try {
        await uninstallMut.mutateAsync({ workspaceId, pluginId: target.id });
        setRemoving(null);
        if (managingId === target.id) setManagingId(null);
        toast.push({ tone: "success", title: t("plugins.uninstalledToast", { name: target.name }) });
      } catch (err) {
        toast.push({ tone: "danger", title: describe(err) });
      }
    });
  };

  return (
    <>
      <Block
        title={t("plugins.installedTitle")}
        lead={t("plugins.installedLead")}
        action={
          <Button size="sm" variant="primary" onClick={() => setManualOpen(true)}>
            {t("plugins.installManual")}
          </Button>
        }
      >
        {installedQuery.isPending ? (
          <PartLoading />
        ) : installedQuery.isError ? (
          <PartError
            title={t("plugins.failed")}
            error={installedQuery.error}
            onRetry={() => void installedQuery.refetch()}
          />
        ) : installed.length === 0 ? (
          <Group>
            <Row title={t("plugins.installedEmpty")} />
          </Group>
        ) : (
          <Group list>
            {installed.map((plugin) => (
              <IdentityRow
                key={plugin.id}
                tile={<MarkTile icon={iconFor(plugin.slug)} />}
                name={`${plugin.name} · v${plugin.version}`}
                description={`${t(`plugins.status.${plugin.status}`)} · ${t("plugins.summary", {
                  tools: plugin.toolCount,
                  hooks: plugin.hookCount,
                  webhooks: plugin.webhookCount,
                })}`}
                trailing={
                  <div className="plugin-row__actions">
                    {plugin.hasUi && plugin.status === "active" && (
                      <AppLink
                        className="app-link plugin-row__open"
                        route="pluginView"
                        params={{ workspaceId, pluginId: plugin.id }}
                      >
                        <Icon icon={ExternalLink} size="sm" />
                        {t("plugins.openApp")}
                      </AppLink>
                    )}
                    <Button size="sm" variant="quiet" onClick={() => setManagingId(plugin.id)}>
                      {t("plugins.manage")}
                    </Button>
                    <Menu>
                      <MenuTrigger asChild>
                        <Button
                          size="sm"
                          variant="quiet"
                          icon={<Icon icon={Ellipsis} size="sm" />}
                          aria-label={plugin.name}
                        />
                      </MenuTrigger>
                      <MenuContent align="end">
                        <MenuItem onSelect={() => toggleStatus(plugin)}>
                          {plugin.status === "active" ? t("plugins.pause") : t("plugins.resume")}
                        </MenuItem>
                        <MenuItem tone="danger" onSelect={() => setRemoving(plugin)}>
                          {t("plugins.uninstall")}
                        </MenuItem>
                      </MenuContent>
                    </Menu>
                  </div>
                }
              />
            ))}
          </Group>
        )}
      </Block>

      <Block title={t("plugins.catalogTitle")} lead={t("plugins.catalogLead")}>
        {catalogQuery.isPending ? (
          <PartLoading />
        ) : catalogQuery.isError ? (
          <PartError
            title={t("plugins.catalogFailed")}
            error={catalogQuery.error}
            onRetry={() => void catalogQuery.refetch()}
          />
        ) : (
          <Group list>
            {(catalogQuery.data ?? []).map((entry) => {
              const alreadyInstalled = installedSlugs.has(entry.slug);
              const tierText = entry.tiers
                .map((tier) =>
                  tier === 1 ? t("plugins.tier.1") : tier === 2 ? t("plugins.tier.2") : t("plugins.tier.3"),
                )
                .join(" · ");
              return (
                <IdentityRow
                  key={entry.slug}
                  tile={<MarkTile icon={iconFor(entry.slug)} />}
                  name={`${entry.name} · v${entry.version}`}
                  description={`${entry.description} (${tierText})`}
                  trailing={
                    alreadyInstalled ? (
                      <span className="conn-hint">{t("plugins.installedBadge")}</span>
                    ) : (
                      <Button
                        size="sm"
                        variant="quiet"
                        loading={installingSlug === entry.slug}
                        onClick={() => setPendingCatalog(entry)}
                      >
                        {t("plugins.installAction")}
                      </Button>
                    )
                  }
                />
              );
            })}
          </Group>
        )}
      </Block>

      {pendingCatalog !== null && (
        <CatalogInstallDialog
          entry={pendingCatalog}
          installing={installingSlug === pendingCatalog.slug}
          onConfirm={(grantedScopes) => installFromCatalog(pendingCatalog, grantedScopes)}
          onClose={() => setPendingCatalog(null)}
        />
      )}

      <InstallManifestDialog
        open={manualOpen}
        workspaceId={workspaceId}
        onClose={() => setManualOpen(false)}
      />

      {managing !== null && (
        <ManagePluginDialog workspaceId={workspaceId} plugin={managing} onClose={() => setManagingId(null)} />
      )}

      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open) setRemoving(null);
        }}
        title={removing ? t("plugins.uninstallTitle", { name: removing.name }) : ""}
        description={t("plugins.uninstallBody")}
        confirmLabel={t("plugins.uninstall")}
        cancelLabel={common("action.cancel")}
        tone="danger"
        confirming={uninstallMut.isPending}
        onConfirm={confirmUninstall}
      />
    </>
  );
}

function InstallManifestDialog({
  open,
  workspaceId,
  onClose,
}: {
  open: boolean;
  workspaceId: string;
  onClose: () => void;
}) {
  const t = useMessages("control");
  const common = useMessages("common");
  const describe = useErrorMessage("control");
  const toast = useToast();
  const installMut = useApiMutation("installPlugin", {
    invalidates: () => [{ method: "listPlugins", args: { workspaceId } }],
  });

  const [raw, setRaw] = useState("");
  const [errorText, setErrorText] = useState<string | null>(null);

  const preview = useMemo((): { manifest: PluginManifest | null; parseError: boolean } => {
    const trimmed = raw.trim();
    if (trimmed === "") return { manifest: null, parseError: false };
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return { manifest: null, parseError: true };
      }
      const candidate = parsed as Partial<PluginManifest>;
      if (typeof candidate.slug !== "string" || typeof candidate.name !== "string") {
        return { manifest: null, parseError: true };
      }
      return { manifest: candidate as PluginManifest, parseError: false };
    } catch {
      return { manifest: null, parseError: true };
    }
  }, [raw]);

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (preview.manifest === null) {
      setErrorText(t("plugins.dialog.invalidJson"));
      return;
    }
    setErrorText(null);
    try {
      const grantedScopes = Array.isArray(preview.manifest.permissions) ? preview.manifest.permissions : [];
      const created = await installMut.mutateAsync({
        workspaceId,
        body: { manifest: preview.manifest, grantedScopes },
      });
      toast.push({ tone: "success", title: t("plugins.installedToast", { name: created.name }) });
      setRaw("");
      onClose();
    } catch (err) {
      setErrorText(describe(err));
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        title={t("plugins.dialog.title")}
        description={t("plugins.dialog.lead")}
        closeLabel={common("action.close")}
      >
        <form className="plugin-dialog-form" onSubmit={(event) => void onSubmit(event)}>
          <Field
            label={t("plugins.dialog.manifest")}
            error={errorText ?? (preview.parseError ? t("plugins.dialog.invalidJson") : undefined)}
            required
          >
            <Textarea
              rows={9}
              className="conn-mono"
              value={raw}
              placeholder='{"manifestVersion":1,"slug":"my-plugin","name":"My Plugin","version":"1.0.0","description":"...","permissions":[]}'
              onChange={(event) => {
                setRaw(event.target.value);
                setErrorText(null);
              }}
            />
          </Field>

          {preview.manifest !== null && (
            <div className="plugin-manifest-preview">
              <p className="plugin-manifest-preview__name">
                {preview.manifest.name} ({preview.manifest.slug})
              </p>
              {Array.isArray(preview.manifest.permissions) && preview.manifest.permissions.length > 0 && (
                <ul className="plugin-scope-list">
                  {preview.manifest.permissions.map((scope) => (
                    <li key={scope}>{t(`plugins.scope.${scope as PluginScope}`)}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <GroupActions>
            <Button type="button" variant="quiet" onClick={onClose}>
              {common("action.cancel")}
            </Button>
            <Button type="submit" variant="primary" loading={installMut.isPending}>
              {t("plugins.dialog.submit")}
            </Button>
          </GroupActions>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ManagePluginDialog({
  workspaceId,
  plugin,
  onClose,
}: {
  workspaceId: string;
  plugin: PluginInstallation;
  onClose: () => void;
}) {
  const t = useMessages("control");
  const common = useMessages("common");
  const describe = useErrorMessage("control");
  const toast = useToast();

  const tokensQuery = useApiQuery("listPluginTokens", { workspaceId, pluginId: plugin.id });
  const deliveriesQuery = useApiQuery("listPluginWebhookDeliveries", { workspaceId, pluginId: plugin.id });
  const templates = plugin.manifest.processTemplates ?? [];
  const sectorsQuery = useApiQuery("listSectors", { workspaceId }, { enabled: templates.length > 0 });
  const secretsMut = useApiMutation("setPluginSecrets", {
    ...SECRET,
    invalidates: () => [{ method: "listPlugins", args: { workspaceId } }],
  });
  const createTokenMut = useApiMutation("createPluginToken", {
    ...SECRET,
    invalidates: () => [{ method: "listPluginTokens", args: { workspaceId, pluginId: plugin.id } }],
  });
  const revokeTokenMut = useApiMutation("revokePluginToken", {
    invalidates: () => [{ method: "listPluginTokens", args: { workspaceId, pluginId: plugin.id } }],
  });
  const invokeMut = useApiMutation("invokePluginTool");
  const applyTemplateMut = useApiMutation("applyPluginProcessTemplate");

  const [secretKey, setSecretKey] = useState("");
  const [secretVal, setSecretVal] = useState("");
  const [tokenName, setTokenName] = useState("");
  const [tokenScopes, setTokenScopes] = useState<PluginScope[]>(() => [...plugin.grantedScopes]);
  const [freshToken, setFreshToken] = useState<{ id: string; token: string } | null>(null);
  const [selectedTool, setSelectedTool] = useState(plugin.manifest.tools?.[0]?.name ?? "");
  const [toolArgsRaw, setToolArgsRaw] = useState("{}");
  const [toolResult, setToolResult] = useState<PluginToolInvokeResult | null>(null);
  const [toolError, setToolError] = useState<string | null>(null);
  const [selectedSectorId, setSelectedSectorId] = useState("");
  const [applyingIndex, setApplyingIndex] = useState<number | null>(null);
  const [confirmingTemplate, setConfirmingTemplate] = useState<{
    index: number;
    template: PluginManifestProcessTemplate;
  } | null>(null);

  const activeSectors = useMemo(
    () => (sectorsQuery.data ?? []).filter((sector) => sector.archivedAt === null),
    [sectorsQuery.data],
  );
  const effectiveSectorId = selectedSectorId || activeSectors[0]?.id || "";
  const effectiveSectorName =
    activeSectors.find((sector) => sector.id === effectiveSectorId)?.name ?? effectiveSectorId;
  const effectiveTokenScopes = useMemo(
    () => tokenScopes.filter((scope) => plugin.grantedScopes.includes(scope)),
    [plugin.grantedScopes, tokenScopes],
  );

  const toggleTokenScope = (scope: PluginScope) => {
    setTokenScopes((prev) =>
      prev.includes(scope) ? prev.filter((item) => item !== scope) : [...prev, scope],
    );
  };

  const saveSecret = async (event: FormEvent) => {
    event.preventDefault();
    const key = secretKey.trim();
    const val = secretVal.trim();
    if (!key || !val) return;
    try {
      await secretsMut.mutateAsync({
        workspaceId,
        pluginId: plugin.id,
        body: { secrets: { [key]: val } },
      });
      setSecretKey("");
      setSecretVal("");
      toast.push({ tone: "success", title: t("plugins.detail.secretSaved") });
    } catch (err) {
      toast.push({ tone: "danger", title: describe(err) });
    }
  };

  const removeSecret = async (key: string) => {
    try {
      await secretsMut.mutateAsync({
        workspaceId,
        pluginId: plugin.id,
        body: { secrets: { [key]: null } },
      });
      toast.push({ tone: "success", title: t("plugins.detail.secretRemoved") });
    } catch (err) {
      toast.push({ tone: "danger", title: describe(err) });
    }
  };

  const onCreateToken = async (event: FormEvent) => {
    event.preventDefault();
    const name = tokenName.trim();
    if (!name || effectiveTokenScopes.length === 0) return;
    try {
      const created = await createTokenMut.mutateAsync({
        workspaceId,
        pluginId: plugin.id,
        body: { name, scopes: effectiveTokenScopes },
      });
      setTokenName("");
      setFreshToken({ id: created.id, token: created.token });
    } catch (err) {
      toast.push({ tone: "danger", title: describe(err) });
    }
  };

  const onCopyFreshToken = async () => {
    if (freshToken === null) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard_unavailable");
      await navigator.clipboard.writeText(freshToken.token);
      toast.push({ tone: "success", title: t("plugins.detail.tokenCopied") });
    } catch {
      toast.push({ tone: "danger", title: t("plugins.detail.tokenCopyFailed") });
    }
  };

  const onApplyTemplate = async (templateIndex: number) => {
    if (!effectiveSectorId) return;
    setApplyingIndex(templateIndex);
    try {
      const created = await applyTemplateMut.mutateAsync({
        workspaceId,
        pluginId: plugin.id,
        templateIndex: String(templateIndex),
        body: { sectorId: effectiveSectorId },
      });
      setConfirmingTemplate(null);
      toast.push({ tone: "success", title: t("plugins.detail.templateApplied", { name: created.name }) });
    } catch (err) {
      toast.push({ tone: "danger", title: describe(err) });
    } finally {
      setApplyingIndex(null);
    }
  };

  const onRevokeToken = async (tokenId: string) => {
    try {
      await revokeTokenMut.mutateAsync({ workspaceId, pluginId: plugin.id, tokenId });
      setFreshToken((current) => (current?.id === tokenId ? null : current));
      toast.push({ tone: "success", title: t("plugins.detail.tokenRevoked") });
    } catch (err) {
      toast.push({ tone: "danger", title: describe(err) });
    }
  };

  const onInvokeTool = async (event: FormEvent) => {
    event.preventDefault();
    if (!selectedTool) return;
    let args: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(toolArgsRaw.trim() || "{}");
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        setToolError(t("plugins.detail.testToolInvalidArgs"));
        return;
      }
      args = parsed as Record<string, unknown>;
    } catch {
      setToolError(t("plugins.detail.testToolInvalidArgs"));
      return;
    }
    setToolError(null);
    try {
      const res = await invokeMut.mutateAsync({
        workspaceId,
        pluginId: plugin.id,
        body: { tool: selectedTool, args },
      });
      setToolResult(res);
    } catch (err) {
      setToolError(describe(err));
    }
  };

  const tools = plugin.manifest.tools ?? [];

  return (
    <>
      <Dialog
        open
        onOpenChange={(next) => {
          if (!next) onClose();
        }}
      >
        <DialogContent
          title={t("plugins.detail.title", { name: plugin.name })}
          description={plugin.description}
          closeLabel={common("action.close")}
        >
          <div className="plugin-manage">
            <section className="plugin-manage__section">
              <h4 className="plugin-manage__heading">{t("plugins.detail.scopes")}</h4>
              {plugin.grantedScopes.length === 0 ? (
                <p className="page__muted">{t("plugins.detail.noScopes")}</p>
              ) : (
                <ul className="plugin-scope-list">
                  {plugin.grantedScopes.map((scope) => (
                    <li key={scope}>{t(`plugins.scope.${scope}`)}</li>
                  ))}
                </ul>
              )}
            </section>

            <section className="plugin-manage__section">
              <h4 className="plugin-manage__heading">{t("plugins.detail.secretsTitle")}</h4>
              <p className="page__muted">{t("plugins.detail.secretsLead")}</p>
              {plugin.secretKeys.length > 0 && (
                <Group list>
                  {plugin.secretKeys.map((key) => (
                    <Row
                      key={key}
                      title={<span className="conn-mono">{key}</span>}
                      trailing={
                        <Button size="sm" variant="quiet" onClick={() => void removeSecret(key)}>
                          {t("plugins.detail.secretRemove")}
                        </Button>
                      }
                    />
                  ))}
                </Group>
              )}
              <form className="wire-pair" onSubmit={(event) => void saveSecret(event)}>
                <Field label={t("plugins.detail.secretKey")}>
                  <Input
                    value={secretKey}
                    placeholder="apiToken"
                    onChange={(event) => setSecretKey(event.target.value)}
                  />
                </Field>
                <Field label={t("plugins.detail.secretValue")}>
                  <Input
                    type="password"
                    value={secretVal}
                    onChange={(event) => setSecretVal(event.target.value)}
                  />
                </Field>
                <Button type="submit" size="sm" variant="quiet" loading={secretsMut.isPending}>
                  {t("plugins.detail.secretSave")}
                </Button>
              </form>
            </section>

            <section className="plugin-manage__section">
              <h4 className="plugin-manage__heading">{t("plugins.detail.tokensTitle")}</h4>
              <p className="page__muted">{t("plugins.detail.tokensLead")}</p>
              {freshToken !== null && (
                <Callout tone="info">
                  <div className="plugin-token-box">
                    <span>{t("plugins.detail.tokenCreated")}</span>
                    <code className="conn-mono">{freshToken.token}</code>
                    <Button size="sm" variant="quiet" onClick={() => void onCopyFreshToken()}>
                      {t("plugins.detail.tokenCopy")}
                    </Button>
                  </div>
                </Callout>
              )}
              {tokensQuery.isPending ? (
                <PartLoading />
              ) : tokensQuery.isError ? (
                <PartError
                  title={t("plugins.detail.tokensFailed")}
                  error={tokensQuery.error}
                  onRetry={() => void tokensQuery.refetch()}
                />
              ) : (tokensQuery.data ?? []).length === 0 ? (
                <p className="page__muted">{t("plugins.detail.tokensEmpty")}</p>
              ) : (
                <Group list>
                  {(tokensQuery.data ?? []).map((tok) => {
                    const expiryLabel = tok.expiresAt
                      ? t("plugins.detail.tokenExpires", { date: tok.expiresAt.slice(0, 10) })
                      : t("plugins.detail.tokenNoExpiry");
                    const hintLabel = tok.hint.includes("…") ? tok.hint : `…${tok.hint}`;
                    return (
                      <Row
                        key={tok.id}
                        leading={<Icon icon={KeyRound} size="sm" />}
                        title={tok.name}
                        detail={`${hintLabel} · ${tok.scopes.join(", ")} · ${expiryLabel}`}
                        trailing={
                          <Button size="sm" variant="quiet" onClick={() => void onRevokeToken(tok.id)}>
                            {t("plugins.detail.tokenRevoke")}
                          </Button>
                        }
                      />
                    );
                  })}
                </Group>
              )}
              {plugin.grantedScopes.length > 0 && (
                <form className="plugin-dialog-form" onSubmit={(event) => void onCreateToken(event)}>
                  <fieldset className="plugin-scope-picks">
                    <legend className="vr-visually-hidden">{t("plugins.detail.tokenScopes")}</legend>
                    {plugin.grantedScopes.map((scope) => (
                      <label key={scope} className="plugin-scope-pick">
                        <input
                          type="checkbox"
                          checked={effectiveTokenScopes.includes(scope)}
                          onChange={() => toggleTokenScope(scope)}
                        />
                        <span>{t(`plugins.scope.${scope}`)}</span>
                      </label>
                    ))}
                  </fieldset>
                  <div className="plugin-inline-form">
                    <Input
                      aria-label={t("plugins.detail.tokenName")}
                      placeholder={t("plugins.detail.tokenName")}
                      value={tokenName}
                      onChange={(event) => setTokenName(event.target.value)}
                    />
                    <Button
                      type="submit"
                      size="sm"
                      variant="quiet"
                      disabled={effectiveTokenScopes.length === 0}
                      loading={createTokenMut.isPending}
                    >
                      {t("plugins.detail.tokenCreate")}
                    </Button>
                  </div>
                </form>
              )}
            </section>

            {templates.length > 0 && (
              <section className="plugin-manage__section">
                <h4 className="plugin-manage__heading">{t("plugins.detail.templatesTitle")}</h4>
                <p className="page__muted">{t("plugins.detail.templatesLead")}</p>
                {activeSectors.length === 0 ? (
                  <p className="page__muted">{t("plugins.detail.templateNoSectors")}</p>
                ) : (
                  <>
                    <Field label={t("plugins.detail.templateSector")}>
                      <Select value={effectiveSectorId} onValueChange={setSelectedSectorId}>
                        {activeSectors.map((sector) => (
                          <SelectItem key={sector.id} value={sector.id}>
                            {sector.name}
                          </SelectItem>
                        ))}
                      </Select>
                    </Field>
                    <Group list>
                      {templates
                        .map((template, index) => ({
                          key: `${template.name}:${template.description}`,
                          template,
                          index,
                        }))
                        .map((entry) => (
                          <Row
                            key={entry.key}
                            title={entry.template.name}
                            detail={entry.template.description}
                            trailing={
                              <Button
                                size="sm"
                                variant="quiet"
                                loading={applyingIndex === entry.index}
                                onClick={() =>
                                  setConfirmingTemplate({ index: entry.index, template: entry.template })
                                }
                              >
                                {t("plugins.detail.templateApply")}
                              </Button>
                            }
                          />
                        ))}
                    </Group>
                  </>
                )}
              </section>
            )}

            {tools.length > 0 && (
              <section className="plugin-manage__section">
                <h4 className="plugin-manage__heading">{t("plugins.detail.testToolTitle")}</h4>
                <form className="plugin-dialog-form" onSubmit={(event) => void onInvokeTool(event)}>
                  <Field label={t("plugins.detail.testToolSelect")}>
                    <Select value={selectedTool} onValueChange={setSelectedTool}>
                      {tools.map((tool) => (
                        <SelectItem key={tool.name} value={tool.name}>
                          {tool.name} ({tool.access})
                        </SelectItem>
                      ))}
                    </Select>
                  </Field>
                  <Field label={t("plugins.detail.testToolArgs")} error={toolError ?? undefined}>
                    <Textarea
                      rows={3}
                      className="conn-mono"
                      value={toolArgsRaw}
                      onChange={(event) => {
                        setToolArgsRaw(event.target.value);
                        setToolError(null);
                      }}
                    />
                  </Field>
                  <Button type="submit" size="sm" variant="primary" loading={invokeMut.isPending}>
                    <Icon icon={Play} size="sm" />
                    {t("plugins.detail.testToolRun")}
                  </Button>
                </form>
                {toolResult !== null &&
                  (() => {
                    const card = toolResult.card ? parsePluginCard(toolResult.card) : null;
                    if (card !== null) {
                      return (
                        <PluginCardView
                          card={toPluginCardData(card, {
                            key: `test-${plugin.id}-${selectedTool}`,
                            tool: `plugin_${plugin.slug}__${selectedTool}`,
                            detail: plugin.name,
                            raw: toolResult.content || JSON.stringify(card, null, 2),
                          })}
                        />
                      );
                    }
                    return (
                      <pre className="conn-command">{toolResult.content || JSON.stringify(toolResult)}</pre>
                    );
                  })()}
              </section>
            )}

            {plugin.webhookCount > 0 && (
              <section className="plugin-manage__section">
                <h4 className="plugin-manage__heading">{t("plugins.detail.deliveriesTitle")}</h4>
                {(deliveriesQuery.data ?? []).length === 0 ? (
                  <p className="page__muted">{t("plugins.detail.deliveriesEmpty")}</p>
                ) : (
                  <Group list>
                    {(deliveriesQuery.data ?? []).slice(0, 8).map((item) => (
                      <Row
                        key={item.id}
                        title={`${item.webhookName} · ${item.eventType}`}
                        detail={item.error ?? (item.httpStatus ? `HTTP ${item.httpStatus}` : item.status)}
                      />
                    ))}
                  </Group>
                )}
              </section>
            )}
          </div>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={confirmingTemplate !== null}
        onOpenChange={(next) => {
          if (!next) setConfirmingTemplate(null);
        }}
        title={
          confirmingTemplate
            ? t("plugins.detail.templateConfirmTitle", { name: confirmingTemplate.template.name })
            : ""
        }
        description={
          confirmingTemplate
            ? t("plugins.detail.templateConfirmBody", {
                sector: effectiveSectorName,
                triggers: describeTemplateTriggers(confirmingTemplate.template.spec, t),
              })
            : ""
        }
        confirmLabel={t("plugins.detail.templateConfirmAction")}
        cancelLabel={common("action.cancel")}
        confirming={applyingIndex !== null}
        onConfirm={() => {
          if (confirmingTemplate !== null) {
            void onApplyTemplate(confirmingTemplate.index);
          }
        }}
      />
    </>
  );
}

function describeTemplateTriggers(
  spec: Record<string, unknown>,
  t: ReturnType<typeof useMessages<"control">>,
): string {
  const raw = spec.triggers;
  if (!Array.isArray(raw) || raw.length === 0) {
    return t("plugins.detail.templateTriggerManual");
  }
  const labels: string[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (record.kind === "event" && typeof record.event === "string" && record.event.trim() !== "") {
      labels.push(t("plugins.detail.templateTriggerEvent", { event: record.event.trim() }));
    } else if (record.kind === "schedule" && typeof record.cron === "string" && record.cron.trim() !== "") {
      labels.push(t("plugins.detail.templateTriggerSchedule", { cron: record.cron.trim() }));
    } else if (record.kind === "manual") {
      labels.push(t("plugins.detail.templateTriggerManual"));
    } else if (typeof record.kind === "string" && record.kind.trim() !== "") {
      labels.push(record.kind.trim());
    }
  }
  return labels.length > 0 ? labels.join(", ") : t("plugins.detail.templateTriggerManual");
}

function CatalogInstallDialog({
  entry,
  installing,
  onConfirm,
  onClose,
}: {
  entry: PluginCatalogEntry;
  installing: boolean;
  onConfirm: (grantedScopes: PluginScope[]) => void;
  onClose: () => void;
}) {
  const t = useMessages("control");
  const common = useMessages("common");
  const declared = entry.manifest.permissions;
  const [selectedScopes, setSelectedScopes] = useState<PluginScope[]>(() => [...declared]);

  const toggleScope = (scope: PluginScope) => {
    setSelectedScopes((prev) =>
      prev.includes(scope) ? prev.filter((item) => item !== scope) : [...prev, scope],
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        title={t("plugins.catalog.installTitle", { name: entry.name })}
        description={t("plugins.catalog.installLead")}
        closeLabel={common("action.close")}
      >
        <div className="plugin-dialog-form">
          <div className="plugin-manifest-preview">
            <p className="plugin-manifest-preview__name">
              {entry.name} · v{entry.version}
            </p>
            <p className="page__muted">{entry.description}</p>
            {declared.length === 0 ? (
              <p className="page__muted">{t("plugins.detail.noScopes")}</p>
            ) : (
              <fieldset className="plugin-scope-picks">
                <legend className="vr-visually-hidden">{t("plugins.detail.scopes")}</legend>
                {declared.map((scope) => (
                  <label key={scope} className="plugin-scope-pick">
                    <input
                      type="checkbox"
                      checked={selectedScopes.includes(scope)}
                      onChange={() => toggleScope(scope)}
                    />
                    <span>{t(`plugins.scope.${scope}`)}</span>
                  </label>
                ))}
              </fieldset>
            )}
          </div>
          <GroupActions>
            <Button type="button" variant="quiet" onClick={onClose}>
              {common("action.cancel")}
            </Button>
            <Button
              type="button"
              variant="primary"
              loading={installing}
              onClick={() => onConfirm(selectedScopes)}
            >
              {t("plugins.catalog.installConfirm")}
            </Button>
          </GroupActions>
        </div>
      </DialogContent>
    </Dialog>
  );
}
