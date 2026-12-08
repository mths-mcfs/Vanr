import { isApiError } from "@vanr/client";
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type * as T from "@vanr/contract";
import { DESK_PLATFORMS } from "@vanr/contract";
import * as UI from "@vanr/ui";
import { Copy, Headset, KeyRound, type LucideIcon, Pause, Play, Plug, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { AppLink, useRouteParams } from "../../app/navigation.tsx";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { DeskRuntimeDialog } from "./DeskRuntimeDialog.tsx";
import { PlatformIcon, PROVIDERS_BY_PLATFORM } from "./PlatformIcon.tsx";
import { UnboundBanner } from "./SectorBinding.tsx";

const NONE = "__none__";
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

function Btn({
  label,
  icon,
  onClick,
  variant = "secondary",
  loading,
  ariaLabel,
}: {
  label: string;
  icon?: LucideIcon;
  onClick: () => void;
  variant?: UI.ButtonVariant;
  loading?: boolean;
  ariaLabel?: string;
}) {
  return (
    <UI.Button
      size="sm"
      variant={variant}
      icon={icon && <UI.Icon icon={icon} size="sm" />}
      loading={loading}
      aria-label={ariaLabel}
      onClick={onClick}
    >
      {label}
    </UI.Button>
  );
}

function bridgeFieldErrorKey(
  err: unknown,
): `bridges.error.${"apiToken" | "clientToken" | "webhookSecret" | "verifyToken"}` | null {
  if (!isApiError(err) || err.code !== "invalid_request") return null;
  const field = err.params?.field;
  if (field === "apiToken") return "bridges.error.apiToken";
  if (field === "clientToken") return "bridges.error.clientToken";
  if (field === "webhookSecret") return "bridges.error.webhookSecret";
  if (field === "verifyToken") return "bridges.error.verifyToken";
  return null;
}

function TextField({
  label,
  value,
  onChange,
  type,
  placeholder,
  hint,
  error,
  required,
  disabled,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  type?: string;
  placeholder?: string;
  hint?: string;
  error?: string;
  required?: boolean;
  disabled?: boolean;
}) {
  return (
    <UI.Field label={label} hint={hint} error={error} required={required} disabled={disabled}>
      <UI.Input
        type={type}
        autoComplete={type === "password" ? "off" : undefined}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
      />
    </UI.Field>
  );
}

export function BridgesSection() {
  const t = useMessages("desk");
  const common = useMessages("common");
  const describe = useErrorMessage("desk");
  const toast = UI.useToast();
  const { workspaceId } = useRouteParams("settings");

  const bridgesQuery = useApiQuery("listDeskBridges", { workspaceId });
  const agents = (useApiQuery("listAgents", { workspaceId }).data ?? []).filter((a) => a.archivedAt === null);
  const sectors = useApiQuery("listSectors", { workspaceId }).data ?? [];
  const [dialog, setDialog] = useState<{ open: boolean; bridge: T.DeskBridge | null }>({
    open: false,
    bridge: null,
  });
  const [runtimeFor, setRuntimeFor] = useState<T.DeskBridge | null>(null);
  const [confirm, setConfirm] = useState<{ kind: "rotate" | "revoke"; bridge: T.DeskBridge } | null>(null);
  const [secrets, setSecrets] = useState<SecretBanner | null>(null);
  const [tests, setTests] = useState<Record<string, T.DeskBridgeTestResult>>({});

  const inv = () => [{ method: "listDeskBridges" as const, args: { workspaceId } }];
  const updateBridge = useApiMutation("updateDeskBridge", { invalidates: inv, ...SECRET_OPT });
  const testBridge = useApiMutation("testDeskBridge");
  const rotateSecret = useApiMutation("rotateDeskBridgeSecret", { invalidates: inv, ...SECRET_OPT });
  const deleteBridge = useApiMutation("deleteDeskBridge", { invalidates: inv });
  const failToast = (err: unknown) => {
    const key = bridgeFieldErrorKey(err);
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
  const onToggle = (b: T.DeskBridge) => {
    const enabled = !b.enabled;
    void updateBridge
      .mutateAsync({ workspaceId, bridgeId: b.id, body: { enabled } })
      .then(
        () => toast.push({ tone: "success", title: t(enabled ? "bridges.resumed" : "bridges.paused") }),
        failToast,
      );
  };
  const onConfirm = () => {
    if (!confirm) return;
    const doneErr = (err: unknown) => {
      setConfirm(null);
      failToast(err);
    };
    if (confirm.kind === "rotate") {
      void rotateSecret.mutateAsync({ workspaceId, bridgeId: confirm.bridge.id, body: {} }).then((r) => {
        setConfirm(null);
        setSecrets({
          label: r.bridge.label,
          url: r.tokenizedWebhookUrl ?? r.bridge.webhookUrl,
          secret: r.webhookSecret,
          verifyToken: r.verifyToken,
        });
      }, doneErr);
    } else {
      void deleteBridge.mutateAsync({ workspaceId, bridgeId: confirm.bridge.id }).then(() => {
        setConfirm(null);
        toast.push({ tone: "success", title: t("bridges.revoked") });
      }, doneErr);
    }
  };
  const secretRows = secrets
    ? [
        [t("bridges.webhookUrl"), secrets.url],
        ...(secrets.secret ? [[t("bridges.secretBanner.secret"), secrets.secret]] : []),
        ...(secrets.verifyToken ? [[t("bridges.secretBanner.verifyToken"), secrets.verifyToken]] : []),
      ]
    : [];
  const metaRotateBridge =
    confirm?.kind === "rotate" && isMetaProvider(confirm.bridge.provider) ? confirm.bridge : null;
  const standardConfirm = metaRotateBridge === null ? confirm : null;

  return (
    <div className="bridges">
      <div className="desk-row desk-wrap desk-between">
        <p className="page__muted">{t("bridges.lead")}</p>
        <Btn
          variant="primary"
          icon={Plus}
          label={t("bridges.add")}
          onClick={() => setDialog({ open: true, bridge: null })}
        />
      </div>
      {secrets && (
        <UI.Callout
          tone="warning"
          title={`${t("bridges.secretBanner.title")} · ${secrets.label}`}
          actions={<Btn label={t("bridges.secretBanner.dismiss")} onClick={() => setSecrets(null)} />}
        >
          <p>{t("bridges.secretBanner.body")}</p>
          <div className="desk-grid">
            {secretRows.map(([lbl, val]) => (
              <div key={lbl} className="desk-row desk-wrap desk-between">
                <span>
                  {lbl}: <code className="bridges__code">{val}</code>
                </span>
                <Btn icon={Copy} label={t("bridges.copy")} onClick={() => void copy(val ?? "")} />
              </div>
            ))}
          </div>
        </UI.Callout>
      )}
      {bridgesQuery.isPending ? (
        <div className="page__loading" aria-busy="true">
          <UI.Skeleton shape="block" />
          <UI.Skeleton />
        </div>
      ) : bridgesQuery.isError ? (
        <UI.ErrorState
          title={t("bridges.failed")}
          description={describe(bridgesQuery.error)}
          action={<UI.Button onClick={() => void bridgesQuery.refetch()}>{common("action.retry")}</UI.Button>}
        />
      ) : bridgesQuery.data.length === 0 ? (
        <UI.EmptyState title={t("bridges.empty.title")} description={t("bridges.empty.body")} />
      ) : (
        <ul className="desk-list bridges__list" aria-label={t("bridges.listLabel")}>
          {bridgesQuery.data.map((b) => {
            const agentName = agents.find((a) => a.id === b.agentId)?.name;
            const sectorName = b.sectorId ? (sectors.find((s) => s.id === b.sectorId)?.name ?? null) : null;
            const res = tests[b.id];
            const state = b.enabled ? "active" : "paused";
            return (
              <li key={b.id} className="bridges__row desk-grid" data-state={state}>
                <div className="desk-row">
                  <span className="desk-icon-box">
                    <PlatformIcon platform={b.platform} />
                  </span>
                  <div className="desk-grow">
                    <span className="desk-strong">{b.label}</span>
                    <div className="desk-row desk-wrap desk-sm desk-muted">
                      <span className="desk-tone desk-strong" data-tone={b.enabled ? "ok" : "warn"}>
                        {t(`bridges.state.${state}`)}
                      </span>
                      <span>· {t(`provider.${b.provider}`)}</span>
                      <span>
                        · {agentName ? t("bridges.agent", { name: agentName }) : t("bridges.agentNone")}
                      </span>
                      <span>
                        · {t(b.autoReplyEnabled ? "bridges.autoReply.on" : "bridges.autoReply.off")}
                      </span>
                      {b.sectorId && (
                        <span>
                          · {t("bridges.sector", { name: sectorName ?? t("bridges.sectorUnknown") })}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
                {b.sectorId == null && <UnboundBanner />}
                {b.webhookUrl && b.provider !== "email_imap" && (
                  <div className="desk-row desk-wrap desk-sm desk-muted">
                    <span>{t("bridges.webhookUrl")}:</span>
                    <code className="bridges__code">{b.webhookUrl}</code>
                    <Btn
                      variant="ghost"
                      icon={Copy}
                      label={t("bridges.copy")}
                      ariaLabel={`${t("bridges.copy")} ${b.label}`}
                      onClick={() => void copy(b.webhookUrl)}
                    />
                  </div>
                )}
                {res && (
                  <p className="desk-tone desk-sm" data-tone={res.ok ? "ok" : "bad"}>
                    {res.message}
                  </p>
                )}
                <div className="desk-row desk-wrap">
                  <Btn
                    icon={Plug}
                    label={t("bridges.test")}
                    loading={testBridge.isPending && testBridge.variables?.bridgeId === b.id}
                    onClick={() => onTest(b)}
                  />
                  <Btn label={t("bridges.edit")} onClick={() => setDialog({ open: true, bridge: b })} />
                  <Btn
                    icon={Headset}
                    label={t("bridges.deskRuntime")}
                    ariaLabel={t("bridges.deskRuntimeFor", { label: b.label })}
                    onClick={() => setRuntimeFor(b)}
                  />
                  {b.provider !== "email_imap" && (
                    <Btn
                      icon={KeyRound}
                      label={t("bridges.rotate")}
                      onClick={() => setConfirm({ kind: "rotate", bridge: b })}
                    />
                  )}
                  <Btn
                    icon={b.enabled ? Pause : Play}
                    label={t(b.enabled ? "bridges.pause" : "bridges.resume")}
                    loading={updateBridge.isPending && updateBridge.variables?.bridgeId === b.id}
                    onClick={() => onToggle(b)}
                  />
                  <Btn
                    variant="ghost"
                    icon={Trash2}
                    label={t("bridges.revoke")}
                    onClick={() => setConfirm({ kind: "revoke", bridge: b })}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {dialog.open && (
        <BridgeDialog
          key={dialog.bridge?.id ?? "new"}
          workspaceId={workspaceId}
          bridge={dialog.bridge}
          agents={agents}
          onClose={() => setDialog({ open: false, bridge: null })}
          onSecrets={setSecrets}
        />
      )}
      {runtimeFor && (
        <DeskRuntimeDialog
          key={runtimeFor.id}
          workspaceId={workspaceId}
          bridge={runtimeFor}
          onClose={() => setRuntimeFor(null)}
        />
      )}
      {metaRotateBridge && (
        <RotateMetaDialog
          key={metaRotateBridge.id}
          bridge={metaRotateBridge}
          busy={rotateSecret.isPending}
          onClose={() => setConfirm(null)}
          onSubmit={(body) => {
            void rotateSecret.mutateAsync({ workspaceId, bridgeId: metaRotateBridge.id, body }).then((r) => {
              setConfirm(null);
              setSecrets({
                label: r.bridge.label,
                url: r.tokenizedWebhookUrl ?? r.bridge.webhookUrl,
                secret: r.webhookSecret,
                verifyToken: r.verifyToken,
              });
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
        size="sm"
        title={t("bridges.rotateConfirm.title", { label: bridge.label })}
        description={t("bridges.rotateMeta.body")}
        closeLabel={common("action.close")}
        footer={
          <>
            <UI.Button variant="secondary" disabled={busy} onClick={onClose}>
              {common("action.cancel")}
            </UI.Button>
            <UI.Button variant="primary" loading={busy} disabled={!canRotate} onClick={submit}>
              {t("bridges.rotate")}
            </UI.Button>
          </>
        }
      >
        <form
          className="desk-grid"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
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
        </form>
      </UI.DialogContent>
    </UI.Dialog>
  );
}

function BridgeDialog({
  workspaceId,
  bridge,
  agents,
  onClose,
  onSecrets,
}: {
  workspaceId: string;
  bridge: T.DeskBridge | null;
  agents: readonly { id: string; name: string }[];
  onClose: () => void;
  onSecrets: (b: SecretBanner) => void;
}) {
  const t = useMessages("desk");
  const common = useMessages("common");
  const describe = useErrorMessage("desk");
  const toast = UI.useToast();
  const [f, setF] = useState({
    platform: (bridge?.platform ?? "whatsapp") as T.DeskPlatform,
    provider: (bridge?.provider ?? "uazapi") as T.DeskProvider,
    label: bridge?.label ?? "",
    baseUrl: bridge?.baseUrl ?? "",
    accountRef: bridge?.accountRef ?? "",
    apiToken: "",
    clientToken: "",
    clearClientToken: false,
    webhookSecret: "",
    verifyToken: "",
    mailConnectionId: bridge?.mailConnectionId ?? "",
    agentId: bridge?.agentId ?? NONE,
    allowlist: (bridge?.allowlist ?? []).join("\n"),
    autoReplyEnabled: bridge?.autoReplyEnabled ?? false,
  });
  const set = (patch: Partial<typeof f>) => setF((cur) => ({ ...cur, ...patch }));
  const mailQuery = useApiQuery("listMailAccounts", { workspaceId }, { enabled: f.platform === "email" });
  const activeImap = (mailQuery.data ?? []).filter((a) => a.via === "imap" && a.status === "active");
  const inv = () => [{ method: "listDeskBridges" as const, args: { workspaceId } }];
  const createMut = useApiMutation("createDeskBridge", { invalidates: inv, ...SECRET_OPT });
  const updateMut = useApiMutation("updateDeskBridge", { invalidates: inv, ...SECRET_OPT });
  const busy = createMut.isPending || updateMut.isPending;
  const isMeta = isMetaProvider(f.provider);
  const refKey = REF_KEY[f.provider];
  const needsBaseUrl = f.provider === "uazapi" || f.provider === "zapi";
  const norm = (v: string | null | undefined) => v?.trim() || null;
  const urlChanged =
    bridge !== null &&
    f.provider !== "email_imap" &&
    f.baseUrl.trim() !== "" &&
    f.baseUrl.trim() !== (bridge.baseUrl ?? "");
  const refChanged =
    bridge !== null && f.provider !== "email_imap" && norm(f.accountRef) !== norm(bridge.accountRef);
  const mailChanged =
    bridge !== null &&
    f.provider === "email_imap" &&
    norm(f.mailConnectionId) !== norm(bridge.mailConnectionId);
  const destChanged = urlChanged || refChanged || mailChanged;

  const hasValidImap = f.provider !== "email_imap" || activeImap.some((a) => a.id === f.mailConnectionId);
  const staleImap =
    f.provider === "email_imap" &&
    bridge !== null &&
    !mailQuery.isPending &&
    activeImap.length > 0 &&
    !hasValidImap;

  const apiTokenRequired = f.provider !== "email_imap" && (bridge === null || destChanged);
  const webhookSecretTrim = f.webhookSecret.trim();
  const verifyTokenTrim = f.verifyToken.trim();
  const webhookSecretRequired = isMeta && (bridge === null || destChanged);
  const webhookSecretTooShort = webhookSecretTrim.length > 0 && webhookSecretTrim.length < MIN_SECRET_LEN;
  const verifyTokenTooShort = verifyTokenTrim.length > 0 && verifyTokenTrim.length < MIN_SECRET_LEN;
  const zapiClientRequired = f.provider === "zapi" && bridge !== null && destChanged;
  const zapiClientOk = !zapiClientRequired || f.clientToken.trim() !== "" || f.clearClientToken;
  const webhookSecretOk =
    !isMeta ||
    (webhookSecretRequired
      ? webhookSecretTrim.length >= MIN_SECRET_LEN
      : webhookSecretTrim === "" || webhookSecretTrim.length >= MIN_SECRET_LEN);
  const verifyTokenOk = !isMeta || !verifyTokenTooShort;

  const canSubmit =
    f.label.trim() !== "" &&
    hasValidImap &&
    (!needsBaseUrl || f.baseUrl.trim() !== "") &&
    (!refKey || f.accountRef.trim() !== "") &&
    (!apiTokenRequired || f.apiToken.trim() !== "") &&
    zapiClientOk &&
    webhookSecretOk &&
    verifyTokenOk;

  const submit = () => {
    if (!canSubmit || busy) return;
    const shared: T.UpdateDeskBridgeInput = {
      label: f.label.trim(),
      agentId: f.agentId === NONE ? null : f.agentId,
      allowlist: f.allowlist
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean),
      autoReplyEnabled: f.autoReplyEnabled,
      ...(f.provider === "email_imap" && (bridge === null || mailChanged)
        ? { mailConnectionId: f.mailConnectionId || null }
        : {}),
      ...(f.provider !== "email_imap" && f.baseUrl.trim() && (bridge === null || urlChanged)
        ? { baseUrl: f.baseUrl.trim() }
        : {}),
      ...(f.provider !== "email_imap" && f.accountRef.trim() && (bridge === null || refChanged)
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
      toast.push({ tone: "danger", title: key ? t(key) : describe(err) });
    };
    if (bridge === null) {
      const body: T.CreateDeskBridgeInput = {
        ...shared,
        platform: f.platform,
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
      void updateMut.mutateAsync({ workspaceId, bridgeId: bridge.id, body: shared }).then((r) => {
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

  return (
    <UI.Dialog
      open
      onOpenChange={(o) => {
        if (!o && !busy) onClose();
      }}
    >
      <UI.DialogContent
        title={bridge ? t("bridges.dialog.editTitle", { label: bridge.label }) : t("bridges.add")}
        closeLabel={common("action.close")}
        footer={
          <>
            <UI.Button variant="secondary" disabled={busy} onClick={onClose}>
              {common("action.cancel")}
            </UI.Button>
            <UI.Button variant="primary" loading={busy} disabled={!canSubmit} onClick={submit}>
              {t(bridge ? "bridges.dialog.save" : "bridges.dialog.create")}
            </UI.Button>
          </>
        }
      >
        <form
          className="desk-grid"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          {bridge === null && (
            <UI.Field label={t("context.platform")}>
              <div className="desk-seg" role="tablist" aria-label={t("context.platform")}>
                {DESK_PLATFORMS.map((p) => (
                  <button
                    key={p}
                    type="button"
                    role="tab"
                    className="desk-seg__item"
                    aria-selected={f.platform === p}
                    onClick={() =>
                      set({
                        platform: p,
                        provider: PROVIDERS_BY_PLATFORM[p][0] ?? "uazapi",
                        baseUrl: "",
                        accountRef: "",
                        clientToken: "",
                        webhookSecret: "",
                        verifyToken: "",
                      })
                    }
                  >
                    <PlatformIcon platform={p} />
                    <span>{t(`platform.${p}`)}</span>
                  </button>
                ))}
              </div>
            </UI.Field>
          )}
          {bridge === null && f.platform === "whatsapp" && (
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
              <UI.Callout tone="info">
                <p>{t("bridges.dialog.mailNone")}</p>
                <AppLink
                  className="app-link"
                  route="settings"
                  params={{ workspaceId, section: "data-sources" }}
                  onClick={onClose}
                >
                  {t("bridges.dialog.mailLink")}
                </AppLink>
              </UI.Callout>
            )
          ) : (
            <>
              {destChanged && <UI.Callout tone="warning">{t("bridges.dialog.destChangeNotice")}</UI.Callout>}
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
                  bridge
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
                      bridge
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
                  {bridge !== null && (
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
                  )}
                </>
              )}
            </>
          )}
          <UI.Field label={t("bridges.dialog.defaultAgent")}>
            <UI.Select value={f.agentId} onValueChange={(v) => set({ agentId: v })}>
              <UI.SelectItem value={NONE}>{t("bridges.agentNone")}</UI.SelectItem>
              {agents.map((a) => (
                <UI.SelectItem key={a.id} value={a.id}>
                  {a.name}
                </UI.SelectItem>
              ))}
            </UI.Select>
          </UI.Field>
          <UI.Field label={t("bridges.dialog.allowlist")} hint={t("bridges.dialog.allowlistHint")}>
            <UI.Textarea rows={3} value={f.allowlist} onChange={(e) => set({ allowlist: e.target.value })} />
          </UI.Field>
          <UI.Switch
            label={t("bridges.dialog.autoReply")}
            hint={t("bridges.dialog.autoReplyHint")}
            checked={f.autoReplyEnabled}
            onCheckedChange={(v) => set({ autoReplyEnabled: v })}
          />
        </form>
      </UI.DialogContent>
    </UI.Dialog>
  );
}
