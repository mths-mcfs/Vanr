import { isApiError } from "@vanr/client";
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type * as T from "@vanr/contract";
import { DESK_PLATFORMS } from "@vanr/contract";
import * as UI from "@vanr/ui";
import { ChevronLeft, ChevronRight, Copy, Ellipsis } from "lucide-react";
import { type ReactNode, useState } from "react";
import { z } from "zod";
import { AppLink, useGo, useRouteParams, useSearch } from "../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import {
  AudienceFields,
  BridgeNote as Note,
  parseSenderLines,
  BridgeTextField as TextField,
} from "./AudienceFields.tsx";
import { DeskRuntimeDialog, RUNTIME_PARTS, type RuntimePart } from "./DeskRuntimeDialog.tsx";
import { DEFAULT_DEBOUNCE_MS, DESK_TOOLS, formOf, same } from "./deskRuntime.ts";
import { PlatformIcon, PROVIDERS_BY_PLATFORM } from "./PlatformIcon.tsx";

const SECRET_OPT = { gcTime: 0 } as const;
const MIN_SECRET_LEN = 16;
const META_PROVIDERS: ReadonlySet<T.DeskProvider> = new Set([
  "whatsapp_cloud",
  "instagram_meta",
  "messenger_meta",
]);
const isMetaProvider = (p: T.DeskProvider) => META_PROVIDERS.has(p);
const REF_KEY: Partial<
  Record<
    T.DeskProvider,
    `bridges.dialog.accountRef.${"zapi" | "whatsapp_cloud" | "instagram_meta" | "messenger_meta"}`
  >
> = {
  zapi: "bridges.dialog.accountRef.zapi",
  whatsapp_cloud: "bridges.dialog.accountRef.whatsapp_cloud",
  instagram_meta: "bridges.dialog.accountRef.instagram_meta",
  messenger_meta: "bridges.dialog.accountRef.messenger_meta",
};
type SecretBanner = { label: string; url: string; secret: string; verifyToken: string | null };

const Search = z.object({
  bridge: z.string().optional(),
  view: z.enum([...RUNTIME_PARTS, "connection"]).optional(),
  connect: z.enum(["new", ...DESK_PLATFORMS]).optional(),
});
type Search = z.infer<typeof Search>;
const NO_SEARCH: Search = {};
type View = NonNullable<Search["view"]>;

function bridgeFieldErrorKey(
  err: unknown,
):
  | `bridges.error.${"apiToken" | "clientToken" | "webhookSecret" | "verifyToken"}`
  | "deskRuntime.stale.title"
  | null {
  if (!isApiError(err)) return null;
  if (err.code === "version.stale") return "deskRuntime.stale.title";
  if (err.code !== "invalid_request") return null;
  const field = err.params?.field;
  if (field === "apiToken") return "bridges.error.apiToken";
  if (field === "clientToken") return "bridges.error.clientToken";
  if (field === "webhookSecret") return "bridges.error.webhookSecret";
  if (field === "verifyToken") return "bridges.error.verifyToken";
  return null;
}

function CopyRow({ label, value, onCopy }: { label: string; value: string; onCopy: () => void }) {
  const t = useMessages("desk");
  return (
    <div className="bridges-copy">
      <span className="bridges-copy__label">{label}</span>
      <code className="bridges-code">{value}</code>
      <UI.Button
        size="sm"
        variant="quiet"
        icon={<UI.Icon icon={Copy} size="sm" />}
        aria-label={t("bridges.copyValue", { label })}
        onClick={onCopy}
      />
    </div>
  );
}

function stateKey(b: T.DeskBridge, sector: T.Sector | undefined) {
  if (!b.enabled) return "bridges.state.off" as const;
  if (!b.sectorId)
    return b.autoReplyEnabled
      ? ("bridges.state.waitsForSector" as const)
      : ("bridges.state.unbound" as const);
  if (!b.autoReplyEnabled) return "bridges.state.byHand" as const;
  if (sector?.status === "paused") return "bridges.state.sectorPaused" as const;
  return "bridges.state.answering" as const;
}

export function BridgesSection() {
  const t = useMessages("desk");
  const common = useMessages("common");
  const describe = useErrorMessage("desk");
  const toast = UI.useToast();
  const go = useGo();
  const { workspaceId } = useRouteParams("settings");
  const search = useSearch(Search, NO_SEARCH);

  const bridgesQuery = useApiQuery("listDeskBridges", { workspaceId });
  const sectors = useApiQuery("listSectors", { workspaceId, query: {} }).data ?? [];
  const [confirm, setConfirm] = useState<{ kind: "rotate" | "revoke"; bridge: T.DeskBridge } | null>(null);
  const [secrets, setSecrets] = useState<SecretBanner | null>(null);
  const [tests, setTests] = useState<Record<string, T.DeskBridgeTestResult>>({});

  const inv = () => [{ method: "listDeskBridges" as const, args: { workspaceId } }];
  const updateBridge = useApiMutation("updateDeskBridge", { invalidates: inv, ...SECRET_OPT });
  const testBridge = useApiMutation("testDeskBridge");
  const rotateSecret = useApiMutation("rotateDeskBridgeSecret", { invalidates: inv, ...SECRET_OPT });
  const deleteBridge = useApiMutation("deleteDeskBridge", { invalidates: inv });
  const open = (next: Search) => void go("settings", { workspaceId, section: "bridges" }, { search: next });
  const close = () => open({});
  const closePart = () => open(search.bridge !== undefined ? { bridge: search.bridge } : {});
  const failToast = (err: unknown) => {
    const key = bridgeFieldErrorKey(err);
    if (key === "deskRuntime.stale.title") void bridgesQuery.refetch();
    toast.push({ tone: "danger", title: key ? t(key) : describe(err) });
  };
  const copy = async (val: string) => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard_unavailable");
      await navigator.clipboard.writeText(val);
      toast.push({ tone: "info", title: t("bridges.copied") });
    } catch {
      toast.push({ tone: "danger", title: t("bridges.copyFailed") });
    }
  };
  const onTest = (b: T.DeskBridge) =>
    void testBridge.mutateAsync({ workspaceId, bridgeId: b.id }).then((r) => {
      setTests((p) => ({ ...p, [b.id]: r }));
      toast.push({ tone: r.ok ? "success" : "danger", title: r.ok ? t("bridges.testOk") : r.message });
    }, failToast);
  const onToggle = (b: T.DeskBridge, enabled: boolean) =>
    void updateBridge
      .mutateAsync({ workspaceId, bridgeId: b.id, body: { enabled } })
      .then(
        () => toast.push({ tone: "success", title: t(enabled ? "bridges.resumed" : "bridges.paused") }),
        failToast,
      );
  const onAutoReply = (b: T.DeskBridge, autoReplyEnabled: boolean) =>
    void updateBridge.mutateAsync({ workspaceId, bridgeId: b.id, body: { autoReplyEnabled } }).then(
      () =>
        toast.push({
          tone: "success",
          title: t(autoReplyEnabled ? "bridges.autoReply.turnedOn" : "bridges.autoReply.turnedOff"),
        }),
      failToast,
    );
  const showSecrets = (r: T.DeskBridgeSecretRotated) =>
    setSecrets({
      label: r.bridge.label,
      url: r.tokenizedWebhookUrl ?? r.bridge.webhookUrl,
      secret: r.webhookSecret,
      verifyToken: r.verifyToken,
    });
  const onConfirm = () => {
    if (!confirm) return;
    const doneErr = (err: unknown) => {
      setConfirm(null);
      failToast(err);
    };
    if (confirm.kind === "rotate") {
      void rotateSecret.mutateAsync({ workspaceId, bridgeId: confirm.bridge.id, body: {} }).then((r) => {
        setConfirm(null);
        showSecrets(r);
      }, doneErr);
    } else {
      void deleteBridge.mutateAsync({ workspaceId, bridgeId: confirm.bridge.id }).then(() => {
        setConfirm(null);
        close();
        toast.push({ tone: "success", title: t("bridges.revoked") });
      }, doneErr);
    }
  };
  const metaRotateBridge =
    confirm?.kind === "rotate" && isMetaProvider(confirm.bridge.provider) ? confirm.bridge : null;
  const standardConfirm = metaRotateBridge === null ? confirm : null;

  const bridges = bridgesQuery.data ?? [];
  const opened = search.bridge !== undefined ? bridges.find((b) => b.id === search.bridge) : undefined;
  const link = (b: T.DeskBridge, view: View) => (
    <AppLink route="settings" params={{ workspaceId, section: "bridges" }} search={{ bridge: b.id, view }} />
  );

  let body: ReactNode;
  if (bridgesQuery.isPending) body = <ScreenLoading />;
  else if (bridgesQuery.isError)
    body = (
      <ScreenError
        title={t("bridges.failed")}
        error={bridgesQuery.error}
        namespace="desk"
        onRetry={() => void bridgesQuery.refetch()}
      />
    );
  else if (bridges.length === 0)
    body = (
      <UI.EmptyState
        title={t("bridges.empty.title")}
        description={t("bridges.empty.body")}
        action={
          <UI.Button variant="primary" onClick={() => open({ connect: "new" })}>
            {t("bridges.add")}
          </UI.Button>
        }
      />
    );
  else if (opened === undefined)
    body = (
      <section aria-label={t("bridges.listLabel")}>
        <UI.Group>
          {bridges.map((b) => {
            const sector = b.sectorId ? sectors.find((s) => s.id === b.sectorId) : undefined;
            return (
              <UI.Row
                key={b.id}
                className="bridges-item"
                leading={
                  <UI.Tile size="sm" className="bridges-tile">
                    <PlatformIcon platform={b.platform} />
                  </UI.Tile>
                }
                title={
                  <AppLink
                    className="bridges-open"
                    route="settings"
                    params={{ workspaceId, section: "bridges" }}
                    search={{ bridge: b.id }}
                  >
                    <span className="bridges-open__name">{b.label}</span>
                    <span className="bridges-open__state">{t(stateKey(b, sector))}</span>
                  </AppLink>
                }
                trailing={
                  <span className="bridges-item__end">
                    <UI.Switch
                      label={
                        <span className="vr-visually-hidden">{t("bridges.onFor", { label: b.label })}</span>
                      }
                      checked={b.enabled}
                      disabled={updateBridge.isPending && updateBridge.variables?.bridgeId === b.id}
                      onCheckedChange={(on) => onToggle(b, on)}
                    />
                    <UI.Icon icon={ChevronRight} className="bridges-item__chevron" />
                  </span>
                }
              />
            );
          })}
          <UI.GroupActions>
            <UI.Button variant="primary" size="sm" onClick={() => open({ connect: "new" })}>
              {t("bridges.add")}
            </UI.Button>
          </UI.GroupActions>
        </UI.Group>
      </section>
    );
  else
    body = (
      <>
        <AppLink className="bridges-back" route="settings" params={{ workspaceId, section: "bridges" }}>
          <UI.Icon icon={ChevronLeft} size="sm" />
          {t("bridges.back")}
        </AppLink>
        {[opened].map((b) => {
          const sector = b.sectorId ? sectors.find((s) => s.id === b.sectorId) : undefined;
          const form = formOf(b);
          const tools = DESK_TOOLS.filter((tool) => tool === "handoff_human" || form.tools.includes(tool));
          const res = tests[b.id];
          const busy = updateBridge.isPending && updateBridge.variables?.bridgeId === b.id;
          const hasWebhook = b.webhookUrl !== "" && b.provider !== "email_imap";
          return (
            <UI.Group key={b.id} role="group" aria-label={b.label}>
              <UI.IdentityRow
                tile={
                  <UI.Tile className="bridges-tile">
                    <PlatformIcon platform={b.platform} />
                  </UI.Tile>
                }
                name={b.label}
                nameAs="h3"
                description={t(stateKey(b, sector))}
                trailing={
                  <UI.Switch
                    label={t("bridges.on")}
                    labelPosition="start"
                    checked={b.enabled}
                    disabled={busy}
                    onCheckedChange={(on) => onToggle(b, on)}
                  />
                }
              />
              <UI.SwitchRow
                title={t("bridges.autoReply.label")}
                detail={b.sectorId ? undefined : t("bridges.autoReply.needsSector")}
                checked={b.autoReplyEnabled}
                disabled={busy}
                onCheckedChange={(on) => onAutoReply(b, on)}
              />
              <UI.Row
                kind="property"
                title={t("bridges.row.speaks")}
                value={form.persona.name || t("bridges.speaks.agent")}
                link={link(b, "speaks")}
              />
              <UI.Row
                kind="property"
                title={t("bridges.row.sector")}
                value={b.sectorId ? (sector?.name ?? t("bridges.sectorUnknown")) : t("bridges.sector.none")}
                link={link(b, "sector")}
              />
              <UI.Row
                kind="property"
                title={t("bridges.row.may")}
                value={t("bridges.may.count", { count: tools.length })}
                link={link(b, "may")}
              />
              <UI.Row
                kind="property"
                title={t("bridges.row.limits")}
                value={t("bridges.limits.wait", {
                  value: t("deskRuntime.debounce.seconds", {
                    n: (form.debounceMs ?? DEFAULT_DEBOUNCE_MS) / 1000,
                  }),
                })}
                link={link(b, "limits")}
              />
              <UI.Row
                kind="property"
                title={t("bridges.row.connection")}
                value={`${t(`provider.${b.provider}`)} · ${t(`bridges.audience.${b.audienceMode}`)}`}
                link={link(b, "connection")}
              />
              <UI.GroupActions className="bridges-actions">
                {res && (
                  <span className="bridges-tone bridges-actions__result" data-tone={res.ok ? "ok" : "bad"}>
                    {res.message}
                  </span>
                )}
                <UI.Button
                  size="sm"
                  variant="quiet"
                  loading={testBridge.isPending && testBridge.variables?.bridgeId === b.id}
                  onClick={() => onTest(b)}
                >
                  {t("bridges.test")}
                </UI.Button>
                <UI.Menu>
                  <UI.MenuTrigger asChild>
                    <UI.Button
                      size="sm"
                      variant="quiet"
                      icon={<UI.Icon icon={Ellipsis} size="sm" />}
                      aria-label={t("bridges.more", { label: b.label })}
                    />
                  </UI.MenuTrigger>
                  <UI.MenuContent align="end">
                    {hasWebhook && (
                      <UI.MenuItem onSelect={() => void copy(b.webhookUrl)}>
                        {t("bridges.copyWebhook")}
                      </UI.MenuItem>
                    )}
                    {b.provider !== "email_imap" && (
                      <UI.MenuItem onSelect={() => setConfirm({ kind: "rotate", bridge: b })}>
                        {t("bridges.rotate")}
                      </UI.MenuItem>
                    )}
                    <UI.MenuItem tone="danger" onSelect={() => setConfirm({ kind: "revoke", bridge: b })}>
                      {t("bridges.revoke")}
                    </UI.MenuItem>
                  </UI.MenuContent>
                </UI.Menu>
              </UI.GroupActions>
            </UI.Group>
          );
        })}
      </>
    );

  return (
    <div className="bridges">
      {secrets && (
        <>
          <UI.Group label={t("bridges.secretBanner.title", { label: secrets.label })}>
            <CopyRow
              label={t("bridges.webhookUrl")}
              value={secrets.url}
              onCopy={() => void copy(secrets.url)}
            />
            {secrets.secret && (
              <CopyRow
                label={t("bridges.secretBanner.secret")}
                value={secrets.secret}
                onCopy={() => void copy(secrets.secret)}
              />
            )}
            {secrets.verifyToken && (
              <CopyRow
                label={t("bridges.secretBanner.verifyToken")}
                value={secrets.verifyToken}
                onCopy={() => void copy(secrets.verifyToken ?? "")}
              />
            )}
            <UI.GroupActions>
              <UI.Button size="sm" variant="quiet" onClick={() => setSecrets(null)}>
                {t("bridges.secretBanner.dismiss")}
              </UI.Button>
            </UI.GroupActions>
          </UI.Group>
          <Note tone="warn">{t("bridges.secretBanner.body")}</Note>
        </>
      )}
      {body}
      {search.connect !== undefined && (
        <BridgeDialog
          key={`new-${search.connect}`}
          workspaceId={workspaceId}
          bridge={null}
          platform={search.connect === "new" ? null : search.connect}
          onPlatform={(platform) => open({ connect: platform ?? "new" })}
          onClose={close}
          onSecrets={setSecrets}
          onCopy={(v) => void copy(v)}
          onStale={() => void bridgesQuery.refetch()}
        />
      )}
      {opened && search.view === "connection" && (
        <BridgeDialog
          key={opened.id}
          workspaceId={workspaceId}
          bridge={opened}
          platform={opened.platform}
          onPlatform={() => undefined}
          onClose={closePart}
          onSecrets={setSecrets}
          onCopy={(v) => void copy(v)}
          onStale={() => void bridgesQuery.refetch()}
        />
      )}
      {opened && search.view !== undefined && search.view !== "connection" && (
        <DeskRuntimeDialog
          key={`${opened.id}-${search.view}`}
          workspaceId={workspaceId}
          bridge={opened}
          part={search.view as RuntimePart}
          onClose={closePart}
        />
      )}
      {metaRotateBridge && (
        <RotateMetaDialog
          key={metaRotateBridge.id}
          bridge={metaRotateBridge}
          busy={rotateSecret.isPending}
          onClose={() => setConfirm(null)}
          onSubmit={(rotateBody) => {
            void rotateSecret
              .mutateAsync({ workspaceId, bridgeId: metaRotateBridge.id, body: rotateBody })
              .then((r) => {
                setConfirm(null);
                showSecrets(r);
              }, failToast);
          }}
        />
      )}
      <UI.ConfirmDialog
        open={standardConfirm !== null}
        onOpenChange={(o) => {
          if (!o && !rotateSecret.isPending && !deleteBridge.isPending) setConfirm(null);
        }}
        tone={standardConfirm?.kind === "revoke" ? "danger" : "default"}
        title={
          standardConfirm
            ? t(`bridges.${standardConfirm.kind}Confirm.title`, { label: standardConfirm.bridge.label })
            : ""
        }
        description={standardConfirm ? t(`bridges.${standardConfirm.kind}Confirm.body`) : ""}
        confirmLabel={
          standardConfirm ? t(standardConfirm.kind === "rotate" ? "bridges.rotate" : "bridges.revoke") : ""
        }
        cancelLabel={common("action.cancel")}
        confirming={rotateSecret.isPending || deleteBridge.isPending}
        onConfirm={onConfirm}
      />
    </div>
  );
}

function RotateMetaDialog({
  bridge,
  busy,
  onClose,
  onSubmit,
}: {
  bridge: T.DeskBridge;
  busy: boolean;
  onClose: () => void;
  onSubmit: (body: { webhookSecret?: string; verifyToken?: string }) => void;
}) {
  const t = useMessages("desk");
  const common = useMessages("common");
  const [webhookSecret, setWebhookSecret] = useState("");
  const [verifyToken, setVerifyToken] = useState("");
  const secretTrim = webhookSecret.trim();
  const verifyTrim = verifyToken.trim();
  const secretTooShort = secretTrim.length > 0 && secretTrim.length < MIN_SECRET_LEN;
  const verifyTooShort = verifyTrim.length > 0 && verifyTrim.length < MIN_SECRET_LEN;
  const canRotate = !secretTooShort && !verifyTooShort;
  const submit = () => {
    if (!canRotate || busy) return;
    onSubmit({
      ...(secretTrim ? { webhookSecret: secretTrim } : {}),
      ...(verifyTrim ? { verifyToken: verifyTrim } : {}),
    });
  };
  return (
    <UI.Dialog
      open
      onOpenChange={(o) => {
        if (!o && !busy) onClose();
      }}
    >
      <UI.DialogContent
        title={t("bridges.rotateConfirm.title", { label: bridge.label })}
        description={t("bridges.rotateMeta.body")}
        closeLabel={common("action.close")}
        footer={
          <>
            <UI.Button variant="quiet" disabled={busy} onClick={onClose}>
              {common("action.cancel")}
            </UI.Button>
            <UI.Button variant="primary" loading={busy} disabled={!canRotate} onClick={submit}>
              {t("bridges.rotate")}
            </UI.Button>
          </>
        }
      >
        <form
          className="bridges-dialog"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <UI.Group className="bridges-fields">
            <TextField
              type="password"
              label={t("bridges.rotateMeta.secret")}
              placeholder={t("bridges.dialog.webhookSecretKeep")}
              hint={t("bridges.rotateMeta.secretHint")}
              error={secretTooShort ? t("bridges.dialog.secretMinLength") : undefined}
              value={webhookSecret}
              onChange={setWebhookSecret}
            />
            <TextField
              type="password"
              label={t("bridges.dialog.verifyToken")}
              hint={t("bridges.dialog.verifyTokenHint")}
              error={verifyTooShort ? t("bridges.dialog.secretMinLength") : undefined}
              value={verifyToken}
              onChange={setVerifyToken}
            />
          </UI.Group>
        </form>
      </UI.DialogContent>
    </UI.Dialog>
  );
}

function BridgeDialog({
  workspaceId,
  bridge,
  platform,
  onPlatform,
  onClose,
  onSecrets,
  onCopy,
  onStale,
}: {
  workspaceId: string;
  bridge: T.DeskBridge | null;
  platform: T.DeskPlatform | null;
  onPlatform: (platform: T.DeskPlatform | null) => void;
  onClose: () => void;
  onSecrets: (b: SecretBanner) => void;
  onCopy: (value: string) => void;
  onStale: () => void;
}) {
  const t = useMessages("desk");
  const common = useMessages("common");
  const describe = useErrorMessage("desk");
  const toast = UI.useToast();
  const [opened] = useState(bridge);
  const [f, setF] = useState({
    provider: (opened?.provider ??
      PROVIDERS_BY_PLATFORM[platform ?? "whatsapp"][0] ??
      "uazapi") as T.DeskProvider,
    label: opened?.label ?? "",
    baseUrl: opened?.baseUrl ?? "",
    accountRef: opened?.accountRef ?? "",
    apiToken: "",
    clientToken: "",
    clearClientToken: false,
    webhookSecret: "",
    verifyToken: "",
    mailConnectionId: opened?.mailConnectionId ?? "",
    pluginInstallationId: opened?.pluginInstallationId ?? "",
    audienceMode: (opened?.audienceMode ?? "allowlist") as T.DeskAudienceMode,
    allowlist: (opened?.allowlist ?? []).join("\n"),
    blocklist: (opened?.blocklist ?? []).join("\n"),
  });
  const set = (patch: Partial<typeof f>) => setF((cur) => ({ ...cur, ...patch }));
  const mailQuery = useApiQuery("listMailAccounts", { workspaceId }, { enabled: platform === "email" });
  const activeImap = (mailQuery.data ?? []).filter((a) => a.via === "imap" && a.status === "active");
  const pluginsQuery = useApiQuery("listPlugins", { workspaceId }, { enabled: platform === "plugin" });
  const deskPlugins = (pluginsQuery.data ?? []).filter(
    (p) => p.status === "active" && p.hasDeskAdapter && p.grantedScopes.includes("desk:bridge"),
  );
  const inv = () => [{ method: "listDeskBridges" as const, args: { workspaceId } }];
  const createMut = useApiMutation("createDeskBridge", { invalidates: inv, ...SECRET_OPT });
  const updateMut = useApiMutation("updateDeskBridge", { invalidates: inv, ...SECRET_OPT });
  const busy = createMut.isPending || updateMut.isPending;
  const isMeta = isMetaProvider(f.provider);
  const refKey = REF_KEY[f.provider];
  const needsBaseUrl = f.provider === "uazapi" || f.provider === "zapi";
  const norm = (v: string | null | undefined) => v?.trim() || null;
  const urlChanged =
    opened !== null &&
    f.provider !== "email_imap" &&
    (f.provider === "plugin_adapter"
      ? norm(f.baseUrl) !== norm(opened.baseUrl)
      : f.baseUrl.trim() !== "" && f.baseUrl.trim() !== (opened.baseUrl ?? ""));
  const refChanged =
    opened !== null && f.provider !== "email_imap" && norm(f.accountRef) !== norm(opened.accountRef);
  const mailChanged =
    opened !== null &&
    f.provider === "email_imap" &&
    norm(f.mailConnectionId) !== norm(opened.mailConnectionId);
  const pluginChanged =
    opened !== null &&
    f.provider === "plugin_adapter" &&
    norm(f.pluginInstallationId) !== norm(opened.pluginInstallationId);
  const destChanged = urlChanged || refChanged || mailChanged || pluginChanged;

  const hasValidImap = f.provider !== "email_imap" || activeImap.some((a) => a.id === f.mailConnectionId);
  const hasValidPlugin =
    f.provider !== "plugin_adapter" || deskPlugins.some((p) => p.id === f.pluginInstallationId);
  const staleImap =
    f.provider === "email_imap" &&
    opened !== null &&
    !mailQuery.isPending &&
    activeImap.length > 0 &&
    !hasValidImap;

  const selectedPlugin = deskPlugins.find((p) => p.id === f.pluginInstallationId);
  const prevPlugin = (pluginsQuery.data ?? []).find((p) => p.id === opened?.pluginInstallationId);
  const pluginApiTokenRequired =
    opened === null
      ? f.baseUrl.trim() !== "" && (selectedPlugin?.secretKeys.length ?? 0) > 0
      : destChanged &&
        (opened.apiTokenConfigured ||
          (selectedPlugin?.secretKeys.length ?? 0) > 0 ||
          (prevPlugin?.secretKeys.length ?? 0) > 0);
  const apiTokenRequired =
    f.provider === "email_imap"
      ? false
      : f.provider === "plugin_adapter"
        ? pluginApiTokenRequired
        : opened === null || destChanged;
  const webhookSecretTrim = f.webhookSecret.trim();
  const verifyTokenTrim = f.verifyToken.trim();
  const webhookSecretRequired = isMeta && (opened === null || destChanged);
  const webhookSecretTooShort = webhookSecretTrim.length > 0 && webhookSecretTrim.length < MIN_SECRET_LEN;
  const verifyTokenTooShort = verifyTokenTrim.length > 0 && verifyTokenTrim.length < MIN_SECRET_LEN;
  const zapiClientRequired = f.provider === "zapi" && opened !== null && destChanged;
  const zapiClientOk = !zapiClientRequired || f.clientToken.trim() !== "" || f.clearClientToken;
  const webhookSecretOk =
    !isMeta ||
    (webhookSecretRequired
      ? webhookSecretTrim.length >= MIN_SECRET_LEN
      : webhookSecretTrim === "" || webhookSecretTrim.length >= MIN_SECRET_LEN);
  const verifyTokenOk = !isMeta || !verifyTokenTooShort;

  const canSubmit =
    platform !== null &&
    f.label.trim() !== "" &&
    hasValidImap &&
    hasValidPlugin &&
    (!needsBaseUrl || f.baseUrl.trim() !== "") &&
    (!refKey || f.accountRef.trim() !== "") &&
    (!apiTokenRequired || f.apiToken.trim() !== "") &&
    zapiClientOk &&
    webhookSecretOk &&
    verifyTokenOk;

  const submit = () => {
    if (!canSubmit || busy || platform === null) return;
    const nextBlocklist = parseSenderLines(f.blocklist);
    const sendAudienceMode =
      opened === null ? f.audienceMode !== "allowlist" : f.audienceMode !== opened.audienceMode;
    const sendBlocklist = opened === null ? nextBlocklist.length > 0 : !same(nextBlocklist, opened.blocklist);
    const shared: T.UpdateDeskBridgeInput = {
      label: f.label.trim(),
      allowlist: parseSenderLines(f.allowlist),
      ...(sendAudienceMode ? { audienceMode: f.audienceMode } : {}),
      ...(sendBlocklist ? { blocklist: nextBlocklist } : {}),
      ...(f.provider === "email_imap" && (opened === null || mailChanged)
        ? { mailConnectionId: f.mailConnectionId || null }
        : {}),
      ...(f.provider === "plugin_adapter" && (opened === null || pluginChanged)
        ? { pluginInstallationId: f.pluginInstallationId || null }
        : {}),
      ...(f.provider === "plugin_adapter" && (opened === null || urlChanged)
        ? f.baseUrl.trim()
          ? { baseUrl: f.baseUrl.trim() }
          : opened !== null
            ? { baseUrl: null }
            : {}
        : f.provider !== "email_imap" && f.baseUrl.trim() && (opened === null || urlChanged)
          ? { baseUrl: f.baseUrl.trim() }
          : {}),
      ...(f.provider !== "email_imap" && f.accountRef.trim() && (opened === null || refChanged)
        ? { accountRef: f.accountRef.trim() }
        : {}),
      ...(f.provider !== "email_imap" && f.apiToken.trim() ? { apiToken: f.apiToken.trim() } : {}),
      ...(isMeta && webhookSecretTrim ? { webhookSecret: webhookSecretTrim } : {}),
      ...(isMeta && verifyTokenTrim ? { verifyToken: verifyTokenTrim } : {}),
      ...(f.provider === "zapi" &&
        (f.clearClientToken
          ? { clientToken: "" }
          : f.clientToken.trim()
            ? { clientToken: f.clientToken.trim() }
            : {})),
    };
    const fail = (err: unknown) => {
      const key = bridgeFieldErrorKey(err);
      if (key === "deskRuntime.stale.title") onStale();
      toast.push({ tone: "danger", title: key ? t(key) : describe(err) });
    };
    if (opened === null) {
      const body: T.CreateDeskBridgeInput = {
        ...shared,
        platform,
        provider: f.provider,
        label: f.label.trim(),
        clientToken: f.provider === "zapi" && f.clientToken.trim() ? f.clientToken.trim() : undefined,
      };
      void createMut.mutateAsync({ workspaceId, body }).then((r) => {
        toast.push({ tone: "success", title: t("bridges.created") });
        if (r.webhookSecret || r.tokenizedWebhookUrl || r.verifyToken) {
          onSecrets({
            label: r.bridge.label,
            url: r.tokenizedWebhookUrl ?? r.bridge.webhookUrl,
            secret: r.webhookSecret,
            verifyToken: r.verifyToken,
          });
        }
        onClose();
      }, fail);
    } else {
      void updateMut
        .mutateAsync({
          workspaceId,
          bridgeId: opened.id,
          body: { ...shared, expectedVersion: opened.version },
        })
        .then((r) => {
          toast.push({ tone: "success", title: t("bridges.updated") });
          if (r.webhookSecret || r.tokenizedWebhookUrl || r.verifyToken) {
            onSecrets({
              label: r.bridge.label,
              url: r.tokenizedWebhookUrl ?? r.bridge.webhookUrl,
              secret: r.webhookSecret ?? "",
              verifyToken: r.verifyToken ?? null,
            });
          }
          onClose();
        }, fail);
    }
  };

  const tile = (p: T.DeskPlatform) => (
    <UI.Tile size="sm" className="bridges-tile">
      <PlatformIcon platform={p} />
    </UI.Tile>
  );

  return (
    <UI.Dialog
      open
      onOpenChange={(o) => {
        if (!o && !busy) onClose();
      }}
    >
      <UI.DialogContent
        title={opened ? t("bridges.row.connection") : t("bridges.add")}
        description={opened ? opened.label : undefined}
        closeLabel={common("action.close")}
        footer={
          platform === null ? undefined : (
            <>
              <UI.Button variant="quiet" disabled={busy} onClick={onClose}>
                {common("action.cancel")}
              </UI.Button>
              <UI.Button variant="primary" loading={busy} disabled={!canSubmit} onClick={submit}>
                {t(opened ? "bridges.dialog.save" : "bridges.dialog.create")}
              </UI.Button>
            </>
          )
        }
      >
        {platform === null ? (
          <UI.Group label={t("bridges.dialog.platform")}>
            {DESK_PLATFORMS.map((p) => (
              <UI.Row
                key={p}
                title={t(`platform.${p}`)}
                leading={tile(p)}
                trailing="chevron"
                onClick={() => onPlatform(p)}
              />
            ))}
          </UI.Group>
        ) : (
          <form
            className="bridges-dialog"
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
          >
            {opened === null ? (
              <UI.Group>
                <UI.Row
                  kind="property"
                  title={t("bridges.dialog.platform")}
                  leading={tile(platform)}
                  value={t(`platform.${platform}`)}
                  trailing="chevron"
                  onClick={() => onPlatform(null)}
                />
              </UI.Group>
            ) : (
              opened.webhookUrl !== "" &&
              opened.provider !== "email_imap" && (
                <UI.Group>
                  <CopyRow
                    label={t("bridges.webhookUrl")}
                    value={opened.webhookUrl}
                    onCopy={() => onCopy(opened.webhookUrl)}
                  />
                </UI.Group>
              )
            )}
            {destChanged && <Note tone="warn">{t("bridges.dialog.destChangeNotice")}</Note>}
            <UI.Group className="bridges-fields">
              {opened === null && platform === "whatsapp" && (
                <UI.Field label={t("bridges.dialog.provider")}>
                  <UI.Select
                    value={f.provider}
                    onValueChange={(v) =>
                      set({
                        provider: v as T.DeskProvider,
                        baseUrl: "",
                        accountRef: "",
                        clientToken: "",
                        webhookSecret: "",
                        verifyToken: "",
                      })
                    }
                  >
                    {PROVIDERS_BY_PLATFORM.whatsapp.map((p) => (
                      <UI.SelectItem key={p} value={p}>
                        {t(`provider.${p}`)}
                      </UI.SelectItem>
                    ))}
                  </UI.Select>
                </UI.Field>
              )}
              <TextField
                label={t("bridges.dialog.label")}
                value={f.label}
                placeholder={t("bridges.dialog.labelPlaceholder")}
                required
                onChange={(v) => set({ label: v })}
              />
              {f.provider === "email_imap" ? (
                activeImap.length > 0 ? (
                  <UI.Field
                    label={t("bridges.dialog.mailAccount")}
                    error={staleImap ? t("bridges.dialog.mailStale") : undefined}
                    required
                  >
                    <UI.Select
                      value={hasValidImap ? f.mailConnectionId : ""}
                      placeholder={t("bridges.dialog.mailAccountPlaceholder")}
                      onValueChange={(v) => set({ mailConnectionId: v })}
                    >
                      {activeImap.map((a) => (
                        <UI.SelectItem key={a.id} value={a.id}>
                          {a.label} · {a.address}
                        </UI.SelectItem>
                      ))}
                    </UI.Select>
                  </UI.Field>
                ) : (
                  <div className="bridges-field">
                    <p className="bridges-field__text">{t("bridges.dialog.mailNone")}</p>
                    <AppLink
                      className="app-link"
                      route="settings"
                      params={{ workspaceId, section: "data-sources" }}
                      onClick={onClose}
                    >
                      {t("bridges.dialog.mailLink")}
                    </AppLink>
                  </div>
                )
              ) : f.provider === "plugin_adapter" ? (
                <>
                  {deskPlugins.length > 0 ? (
                    <UI.Field label={t("bridges.dialog.plugin")} required>
                      <UI.Select
                        value={hasValidPlugin ? f.pluginInstallationId : ""}
                        placeholder={t("bridges.dialog.pluginPlaceholder")}
                        onValueChange={(v) => set({ pluginInstallationId: v })}
                      >
                        {deskPlugins.map((p) => (
                          <UI.SelectItem key={p.id} value={p.id}>
                            {p.name}
                          </UI.SelectItem>
                        ))}
                      </UI.Select>
                    </UI.Field>
                  ) : (
                    <div className="bridges-field">
                      <p className="bridges-field__text">{t("bridges.dialog.pluginNone")}</p>
                      <AppLink
                        className="app-link"
                        route="settings"
                        params={{ workspaceId, section: "plugins" }}
                        onClick={onClose}
                      >
                        {t("bridges.dialog.pluginLink")}
                      </AppLink>
                    </div>
                  )}
                  <TextField
                    type="url"
                    label={t("bridges.dialog.pluginBaseUrlOptional")}
                    value={f.baseUrl}
                    placeholder={t("bridges.dialog.baseUrlPlaceholder")}
                    onChange={(v) => set({ baseUrl: v })}
                  />
                  <TextField
                    type="password"
                    label={t("bridges.dialog.apiToken")}
                    required={apiTokenRequired}
                    value={f.apiToken}
                    placeholder={opened && !apiTokenRequired ? t("bridges.dialog.apiTokenKeep") : undefined}
                    hint={
                      opened !== null && destChanged && apiTokenRequired
                        ? t("bridges.dialog.apiTokenDestHint")
                        : undefined
                    }
                    onChange={(v) => set({ apiToken: v })}
                  />
                </>
              ) : (
                <>
                  <TextField
                    type="url"
                    label={t(needsBaseUrl ? "bridges.dialog.baseUrl" : "bridges.dialog.baseUrlOptional")}
                    value={f.baseUrl}
                    placeholder={t("bridges.dialog.baseUrlPlaceholder")}
                    required={needsBaseUrl}
                    onChange={(v) => set({ baseUrl: v })}
                  />
                  {refKey && (
                    <TextField
                      label={t(refKey)}
                      value={f.accountRef}
                      required
                      onChange={(v) => set({ accountRef: v })}
                    />
                  )}
                  <TextField
                    type="password"
                    label={t("bridges.dialog.apiToken")}
                    value={f.apiToken}
                    placeholder={
                      opened
                        ? t(destChanged ? "bridges.dialog.apiTokenRequired" : "bridges.dialog.apiTokenKeep")
                        : undefined
                    }
                    hint={destChanged ? t("bridges.dialog.apiTokenDestHint") : undefined}
                    required={apiTokenRequired}
                    onChange={(v) => set({ apiToken: v })}
                  />
                  {isMeta && (
                    <>
                      <TextField
                        type="password"
                        label={t("bridges.dialog.webhookSecret")}
                        value={f.webhookSecret}
                        placeholder={
                          opened
                            ? t(
                                destChanged
                                  ? "bridges.dialog.webhookSecretRequired"
                                  : "bridges.dialog.webhookSecretKeep",
                              )
                            : undefined
                        }
                        hint={t("bridges.dialog.webhookSecretHint")}
                        error={webhookSecretTooShort ? t("bridges.dialog.secretMinLength") : undefined}
                        required={webhookSecretRequired}
                        onChange={(v) => set({ webhookSecret: v })}
                      />
                      <TextField
                        type="password"
                        label={t("bridges.dialog.verifyToken")}
                        value={f.verifyToken}
                        hint={t("bridges.dialog.verifyTokenHint")}
                        error={verifyTokenTooShort ? t("bridges.dialog.secretMinLength") : undefined}
                        onChange={(v) => set({ verifyToken: v })}
                      />
                    </>
                  )}
                  {f.provider === "zapi" && (
                    <>
                      <TextField
                        type="password"
                        label={t("bridges.dialog.clientToken")}
                        value={f.clientToken}
                        hint={zapiClientRequired ? t("bridges.dialog.clientTokenDestHint") : undefined}
                        disabled={f.clearClientToken}
                        onChange={(v) => set({ clientToken: v, clearClientToken: false })}
                      />
                      {opened !== null && (
                        <div className="bridges-field">
                          <UI.Checkbox
                            label={t("bridges.dialog.clientTokenClear")}
                            checked={f.clearClientToken}
                            onCheckedChange={(checked) =>
                              set({
                                clearClientToken: checked === true,
                                ...(checked === true ? { clientToken: "" } : {}),
                              })
                            }
                          />
                        </div>
                      )}
                    </>
                  )}
                </>
              )}
              <AudienceFields
                audienceMode={f.audienceMode}
                allowlist={f.allowlist}
                blocklist={f.blocklist}
                onAudienceModeChange={(audienceMode) => set({ audienceMode })}
                onAllowlistChange={(allowlist) => set({ allowlist })}
                onBlocklistChange={(blocklist) => set({ blocklist })}
              />
            </UI.Group>
          </form>
        )}
      </UI.DialogContent>
    </UI.Dialog>
  );
}
