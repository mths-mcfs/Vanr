// External channels section of Settings -> Connectors: Chatwoot, UAZAPI, and Z-API bridges.
// Only workspace admins (`configure`) can view or manage bridges. Outbound auto-reply is off by default
// and gated on an explicit sender allowlist. Secrets are never read back after creation or rotation.
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { prefixKey, useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import {
  EXTERNAL_CHANNEL_PROVIDERS,
  type ExternalChannelBridge,
  type ExternalChannelProvider,
} from "@vanr/contract";
import {
  Button,
  Callout,
  Chip,
  ConfirmDialog,
  Dialog,
  DialogContent,
  EmptyState,
  Field,
  Input,
  Select,
  SelectItem,
  Switch,
  Textarea,
} from "@vanr/ui";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useOutcome } from "../shared.tsx";
import {
  ADDRESS_MAX,
  Block,
  isLost,
  PartError,
  PartLoading,
  SECRET,
  useForgetOnLoss,
  useLatch,
  useReturnFocus,
} from "./shared.tsx";

const READS = ["listExternalChannelBridges", "listChannels", "listAgents"] as const;
const LABEL_MAX = 120;
const TOKEN_MAX = 500;

const PROVIDER_KEY: Record<ExternalChannelProvider, `extCh.provider.${ExternalChannelProvider}`> = {
  chatwoot: "extCh.provider.chatwoot",
  uazapi: "extCh.provider.uazapi",
  zapi: "extCh.provider.zapi",
};

type SecretBanner = {
  bridgeId: string;
  provider: ExternalChannelProvider;
  label: string;
  webhookUrl: string;
  tokenizedWebhookUrl: string | null;
  webhookSecret: string;
  rotated: boolean;
};

function parseAllowlistText(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function ExternalChannels({ workspaceId }: { workspaceId: string }) {
  const t = useMessages("control");
  const outcome = useOutcome();
  const latch = useLatch();
  const focus = useReturnFocus(t("extCh.title"));
  const forget = useForgetOnLoss(workspaceId, READS);
  const client = useVanrClient();
  const queryClient = useQueryClient();
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const bridges = useApiQuery("listExternalChannelBridges", { workspaceId });
  const channels = useApiQuery("listChannels", { workspaceId });
  const agents = useApiQuery("listAgents", { workspaceId });

  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<ExternalChannelBridge | null>(null);
  const [removing, setRemoving] = useState<ExternalChannelBridge | null>(null);
  const [banner, setBanner] = useState<SecretBanner | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [rotatingId, setRotatingId] = useState<string | null>(null);

  const invalidates = () => [{ method: "listExternalChannelBridges" as const, args: { workspaceId } }];
  const updateBridge = useApiMutation("updateExternalChannelBridge", { ...SECRET, invalidates });
  const removeBridge = useApiMutation("deleteExternalChannelBridge", { invalidates });
  const testBridge = useApiMutation("testExternalChannelBridge");
  const rotateSecret = useMutation({
    ...SECRET,
    mutationFn: async (bridge: ExternalChannelBridge) => {
      const result = await client.call("rotateExternalChannelSecret", {
        workspaceId,
        bridgeId: bridge.id,
        body: {},
      });
      if (mountedRef.current) {
        setBanner({
          bridgeId: result.bridge.id,
          provider: result.bridge.provider,
          label: result.bridge.label,
          webhookUrl: result.bridge.webhookUrl,
          tokenizedWebhookUrl: result.tokenizedWebhookUrl,
          webhookSecret: result.webhookSecret,
          rotated: true,
        });
      }
      return result.bridge;
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: prefixKey(client, { method: "listExternalChannelBridges", args: { workspaceId } }),
      });
    },
  });

  const channelNames = new Map((channels.data ?? []).map((ch) => [ch.id, ch.name]));
  const agentNames = new Map((agents.data ?? []).map((ag) => [ag.id, ag.name]));
  const busy =
    updateBridge.isPending || removeBridge.isPending || testBridge.isPending || rotateSecret.isPending;

  const onToggleEnabled = (bridge: ExternalChannelBridge) => {
    latch(() =>
      updateBridge
        .mutateAsync({
          workspaceId,
          bridgeId: bridge.id,
          body: { enabled: !bridge.enabled },
        })
        .then(
          (updated) => {
            outcome.done(
              t(updated.bridge.enabled ? "extCh.resumedToast" : "extCh.pausedToast", {
                name: updated.bridge.label,
              }),
            );
          },
          (error: unknown) => {
            forget(error);
            outcome.failed(error);
          },
        ),
    );
  };

  const onTest = (bridge: ExternalChannelBridge) => {
    setTestingId(bridge.id);
    latch(() =>
      testBridge
        .mutateAsync({ workspaceId, bridgeId: bridge.id })
        .then(
          (result) => {
            if (result.ok) {
              outcome.done(t("extCh.testOk", { name: bridge.label }));
            } else {
              outcome.failed(new Error(result.message));
            }
          },
          (error: unknown) => {
            forget(error);
            outcome.failed(error);
          },
        )
        .finally(() => {
          if (mountedRef.current) setTestingId(null);
        }),
    );
  };

  const onRotate = (bridge: ExternalChannelBridge) => {
    setRotatingId(bridge.id);
    latch(() =>
      rotateSecret
        .mutateAsync(bridge)
        .then(
          () => {
            outcome.done(t("extCh.rotatedToast", { name: bridge.label }));
          },
          (error: unknown) => {
            forget(error);
            outcome.failed(error);
          },
        )
        .finally(() => {
          if (mountedRef.current) setRotatingId(null);
        }),
    );
  };

  const onCopyWebhook = (url: string) => {
    void copyText(url).then((copied) => {
      if (copied) outcome.done(t("extCh.copiedWebhook"));
    });
  };

  const onCopySecret = (secret: string) => {
    void copyText(secret).then((copied) => {
      if (copied) outcome.done(t("extCh.copiedSecret"));
    });
  };

  let body: ReactNode;
  if (bridges.isPending) body = <PartLoading />;
  else if (bridges.isError)
    body = (
      <PartError title={t("extCh.failed")} error={bridges.error} onRetry={() => void bridges.refetch()} />
    );
  else if (bridges.data.length === 0)
    body = <EmptyState title={t("extCh.empty")} description={t("extCh.emptyBody")} />;
  else {
    body = (
      <ul className="wire-list" aria-label={t("extCh.list")}>
        {bridges.data.map((bridge) => {
          const channelLabel = channelNames.get(bridge.channelId);
          const agentLabel = agentNames.get(bridge.agentId);
          return (
            <li key={bridge.id} className="wire-row" data-state={bridge.enabled ? "active" : "suspended"}>
              <div className="wire-row__who">
                <span className="wire-row__name">{bridge.label}</span>
                <span className="wire-row__what">
                  {t("extCh.routeSummary", {
                    provider: t(PROVIDER_KEY[bridge.provider]),
                    channel: channelLabel ? `#${channelLabel}` : bridge.channelId,
                    agent: agentLabel ?? bridge.agentId,
                  })}
                </span>
                <span className="wire-row__address" title={bridge.webhookUrl}>
                  {bridge.webhookUrl}
                </span>
              </div>
              <div className="wire-row__chips">
                <Chip className={bridge.enabled ? "wire-chip--live" : "wire-chip--stopped"}>
                  {t(bridge.enabled ? "extCh.status.active" : "extCh.status.paused")}
                </Chip>
                <Chip className={bridge.autoReplyEnabled ? "wire-chip--attention" : undefined}>
                  {t(bridge.autoReplyEnabled ? "extCh.autoReplyOn" : "extCh.autoReplyOff")}
                </Chip>
              </div>
              <div className="wire-row__actions">
                <Button size="sm" variant="ghost" onClick={() => onCopyWebhook(bridge.webhookUrl)}>
                  {t("extCh.copyWebhook")}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  loading={testingId === bridge.id}
                  disabled={busy}
                  onClick={() => onTest(bridge)}
                >
                  {t("extCh.test")}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => {
                    focus.remember();
                    setEditing(bridge);
                  }}
                >
                  {t("extCh.edit")}
                </Button>
                <Button size="sm" variant="secondary" disabled={busy} onClick={() => onToggleEnabled(bridge)}>
                  {t(bridge.enabled ? "extCh.pause" : "extCh.resume")}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  loading={rotatingId === bridge.id}
                  disabled={busy}
                  onClick={() => onRotate(bridge)}
                >
                  {t("extCh.rotateSecret")}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  aria-label={t("extCh.revokeNamed", { name: bridge.label })}
                  onClick={() => {
                    focus.remember();
                    setRemoving(bridge);
                  }}
                >
                  {t("extCh.revoke")}
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <Block
      title={t("extCh.title")}
      lead={t("extCh.lead")}
      action={
        <Button
          size="sm"
          variant="primary"
          onClick={() => {
            focus.remember();
            setCreating(true);
          }}
        >
          {t("extCh.add")}
        </Button>
      }
    >
      {banner !== null && (
        <Callout
          tone="warning"
          title={t(banner.rotated ? "extCh.secretRotatedTitle" : "extCh.secretCreatedTitle", {
            name: banner.label,
          })}
        >
          <p>{t(banner.tokenizedWebhookUrl ? "extCh.tokenizedOnceBody" : "extCh.chatwootSetupBody")}</p>
          <pre className="mcp-access__command">
            {banner.tokenizedWebhookUrl
              ? `${t("extCh.tokenizedWebhookUrlLabel")}: ${banner.tokenizedWebhookUrl}\n${t("extCh.webhookSecretLabel")}: ${banner.webhookSecret}`
              : `${t("extCh.webhookUrlLabel")}: ${banner.webhookUrl}\n${t("extCh.webhookSecretLabel")}: ${banner.webhookSecret}`}
          </pre>
          <div className="approval__actions">
            <Button
              size="sm"
              variant="secondary"
              onClick={() => onCopyWebhook(banner.tokenizedWebhookUrl ?? banner.webhookUrl)}
            >
              {t(banner.tokenizedWebhookUrl ? "extCh.copyTokenizedWebhook" : "extCh.copyWebhook")}
            </Button>
            <Button size="sm" variant="secondary" onClick={() => onCopySecret(banner.webhookSecret)}>
              {t("extCh.copySecret")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setBanner(null)}>
              {t("extCh.done")}
            </Button>
          </div>
        </Callout>
      )}
      {body}
      {creating && (
        <BridgeDialog
          key={`create-${workspaceId}`}
          workspaceId={workspaceId}
          channels={channels.data ?? []}
          agents={agents.data ?? []}
          onClose={() => setCreating(false)}
          onCloseAutoFocus={focus.onCloseAutoFocus}
          onSecretCreated={(created) => {
            setBanner({
              bridgeId: created.bridge.id,
              provider: created.bridge.provider,
              label: created.bridge.label,
              webhookUrl: created.bridge.webhookUrl,
              tokenizedWebhookUrl: created.tokenizedWebhookUrl,
              webhookSecret: created.webhookSecret,
              rotated: false,
            });
          }}
        />
      )}
      {editing !== null && (
        <BridgeDialog
          key={`edit-${editing.id}`}
          workspaceId={workspaceId}
          existing={editing}
          channels={channels.data ?? []}
          agents={agents.data ?? []}
          onClose={() => setEditing(null)}
          onCloseAutoFocus={focus.onCloseAutoFocus}
          onSecretCreated={(rotated) => {
            setBanner({
              bridgeId: rotated.bridge.id,
              provider: rotated.bridge.provider,
              label: rotated.bridge.label,
              webhookUrl: rotated.bridge.webhookUrl,
              tokenizedWebhookUrl: rotated.tokenizedWebhookUrl,
              webhookSecret: rotated.webhookSecret,
              rotated: true,
            });
          }}
        />
      )}
      <ConfirmDialog
        returnFocus={focus.back}
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open && !removeBridge.isPending) setRemoving(null);
        }}
        tone="danger"
        title={t("extCh.revokeTitle", { name: removing?.label ?? "" })}
        description={t("extCh.revokeBody")}
        confirmLabel={t("extCh.revoke")}
        cancelLabel={t("wire.keep")}
        confirming={removeBridge.isPending}
        onConfirm={() => {
          const target = removing;
          if (target === null) return;
          latch(() =>
            removeBridge.mutateAsync({ workspaceId, bridgeId: target.id }).then(
              () => {
                setRemoving(null);
                setBanner((cur) => (cur?.bridgeId === target.id ? null : cur));
                outcome.done(t("extCh.revokedToast", { name: target.label }));
              },
              (error: unknown) => {
                setRemoving(null);
                forget(error);
                outcome.failed(error);
              },
            ),
          );
        }}
      />
    </Block>
  );
}

function BridgeDialog({
  workspaceId,
  existing,
  channels,
  agents,
  onClose,
  onCloseAutoFocus,
  onSecretCreated,
}: {
  workspaceId: string;
  existing?: ExternalChannelBridge;
  channels: readonly { id: string; name: string }[];
  agents: readonly { id: string; name: string }[];
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
  onSecretCreated?: (created: {
    bridge: ExternalChannelBridge;
    webhookSecret: string;
    tokenizedWebhookUrl: string | null;
  }) => void;
}) {
  const t = useMessages("control");
  const common = useMessages("common");
  const describe = useErrorMessage("control");
  const outcome = useOutcome();
  const latch = useLatch();
  const forget = useForgetOnLoss(workspaceId, READS);
  const client = useVanrClient();
  const queryClient = useQueryClient();

  const [provider, setProvider] = useState<ExternalChannelProvider>(existing?.provider ?? "chatwoot");
  const [label, setLabel] = useState(existing?.label ?? "");
  const [channelId, setChannelId] = useState(existing?.channelId ?? channels[0]?.id ?? "");
  const [agentId, setAgentId] = useState(existing?.agentId ?? agents[0]?.id ?? "");
  const [baseUrl, setBaseUrl] = useState(existing?.baseUrl ?? "");
  const [apiToken, setApiToken] = useState("");
  const [accountId, setAccountId] = useState("");
  const [instanceId, setInstanceId] = useState("");
  const [clientToken, setClientToken] = useState("");
  const [webhookSecret, setWebhookSecret] = useState("");
  const [allowlistText, setAllowlistText] = useState(existing?.allowlist.join("\n") ?? "");
  const [autoReplyEnabled, setAutoReplyEnabled] = useState(existing?.autoReplyEnabled ?? false);

  const create = useMutation({
    ...SECRET,
    mutationFn: async () => {
      const allowlist = parseAllowlistText(allowlistText);
      const created = await client.call("createExternalChannelBridge", {
        workspaceId,
        body: {
          provider,
          label: label.trim(),
          channelId,
          agentId,
          baseUrl: baseUrl.trim(),
          apiToken: apiToken.trim(),
          ...(accountId.trim() ? { accountId: accountId.trim() } : {}),
          ...(instanceId.trim() ? { instanceId: instanceId.trim() } : {}),
          ...(clientToken.trim() ? { clientToken: clientToken.trim() } : {}),
          ...(webhookSecret.trim() ? { webhookSecret: webhookSecret.trim() } : {}),
          allowlist,
          autoReplyEnabled,
        },
      });
      onSecretCreated?.(created);
      return created.bridge;
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: prefixKey(client, { method: "listExternalChannelBridges", args: { workspaceId } }),
      });
    },
  });

  const update = useApiMutation("updateExternalChannelBridge", {
    ...SECRET,
    invalidates: () => [{ method: "listExternalChannelBridges" as const, args: { workspaceId } }],
  });

  const busy = create.isPending || update.isPending;
  const failure = create.error ?? update.error;
  const destinationChanged =
    existing !== undefined &&
    (baseUrl.trim().replace(/\/+$/, "") !== existing.baseUrl ||
      (provider === "zapi" && instanceId.trim().length > 0));
  const needsApiToken = existing === undefined || destinationChanged;
  const needsWebhookSecret = destinationChanged && provider === "chatwoot";
  const needsInstanceId = existing === undefined && provider === "zapi";
  const canSubmit =
    label.trim().length > 0 &&
    channelId.length > 0 &&
    agentId.length > 0 &&
    baseUrl.trim().length > 0 &&
    (!needsApiToken || apiToken.trim().length > 0) &&
    (!needsWebhookSecret || webhookSecret.trim().length >= 16) &&
    (!needsInstanceId || instanceId.trim().length > 0);

  const onSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    if (existing) {
      latch(() =>
        update
          .mutateAsync({
            workspaceId,
            bridgeId: existing.id,
            body: {
              label: label.trim(),
              channelId,
              agentId,
              baseUrl: baseUrl.trim(),
              ...(apiToken.trim() ? { apiToken: apiToken.trim() } : {}),
              ...(accountId.trim() ? { accountId: accountId.trim() } : {}),
              ...(instanceId.trim() ? { instanceId: instanceId.trim() } : {}),
              ...(clientToken.trim() ? { clientToken: clientToken.trim() } : {}),
              ...(webhookSecret.trim() ? { webhookSecret: webhookSecret.trim() } : {}),
              allowlist: parseAllowlistText(allowlistText),
              autoReplyEnabled,
            },
          })
          .then(
            (updated) => {
              if (updated.webhookSecret) {
                onSecretCreated?.({
                  bridge: updated.bridge,
                  webhookSecret: updated.webhookSecret,
                  tokenizedWebhookUrl: updated.tokenizedWebhookUrl ?? null,
                });
              }
              setApiToken("");
              setClientToken("");
              setWebhookSecret("");
              outcome.done(t("extCh.savedToast", { name: label.trim() }));
              onClose();
            },
            (error: unknown) => {
              forget(error);
              if (isLost(error)) {
                onClose();
                outcome.failed(error);
              }
            },
          ),
      );
      return;
    }
    latch(() =>
      create.mutateAsync().then(
        (bridge) => {
          setApiToken("");
          setClientToken("");
          setWebhookSecret("");
          outcome.done(t("extCh.createdToast", { name: bridge.label }));
          onClose();
        },
        (error: unknown) => {
          forget(error);
          if (isLost(error)) {
            onClose();
            outcome.failed(error);
          }
        },
      ),
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent
        onCloseAutoFocus={onCloseAutoFocus}
        size="md"
        closeLabel={common("action.close")}
        title={t(existing ? "extCh.editTitle" : "extCh.addTitle")}
        description={t("extCh.dialogBody")}
      >
        <form className="section-form" onSubmit={onSubmit}>
          <div className="wire-pair">
            {existing === undefined && (
              <Field label={t("extCh.field.provider")} required>
                <Select
                  value={provider}
                  disabled={busy}
                  onValueChange={(value) => setProvider(value as ExternalChannelProvider)}
                >
                  {EXTERNAL_CHANNEL_PROVIDERS.map((each) => (
                    <SelectItem key={each} value={each}>
                      {t(PROVIDER_KEY[each])}
                    </SelectItem>
                  ))}
                </Select>
              </Field>
            )}
            <Field label={t("extCh.field.label")} required>
              <Input
                value={label}
                maxLength={LABEL_MAX}
                disabled={busy}
                placeholder={t("extCh.field.labelPlaceholder")}
                onChange={(e) => setLabel(e.target.value)}
              />
            </Field>
          </div>
          <div className="wire-pair">
            <Field label={t("extCh.field.channel")} required>
              <Select value={channelId} disabled={busy} onValueChange={setChannelId}>
                {channels.map((ch) => (
                  <SelectItem key={ch.id} value={ch.id}>
                    #{ch.name}
                  </SelectItem>
                ))}
              </Select>
            </Field>
            <Field label={t("extCh.field.agent")} required>
              <Select value={agentId} disabled={busy} onValueChange={setAgentId}>
                {agents.map((ag) => (
                  <SelectItem key={ag.id} value={ag.id}>
                    {ag.name}
                  </SelectItem>
                ))}
              </Select>
            </Field>
          </div>
          <Field label={t("extCh.field.baseUrl")} hint={t("extCh.field.baseUrlHint")} required>
            <Input
              type="url"
              value={baseUrl}
              maxLength={ADDRESS_MAX}
              autoComplete="off"
              placeholder="https://"
              disabled={busy}
              onChange={(e) => setBaseUrl(e.target.value)}
            />
          </Field>
          <Field
            label={t("extCh.field.apiToken")}
            hint={t(
              destinationChanged
                ? "extCh.field.apiTokenRequiredOnChangeHint"
                : existing
                  ? "extCh.field.apiTokenKeepHint"
                  : "extCh.field.apiTokenHint",
            )}
            required={needsApiToken}
          >
            <Input
              type="password"
              value={apiToken}
              maxLength={TOKEN_MAX}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              onChange={(e) => setApiToken(e.target.value)}
            />
          </Field>
          {provider === "chatwoot" && (
            <Field label={t("extCh.field.accountId")} hint={t("extCh.field.accountIdHint")}>
              <Input
                value={accountId}
                maxLength={120}
                autoComplete="off"
                disabled={busy}
                onChange={(e) => setAccountId(e.target.value)}
              />
            </Field>
          )}
          {provider === "zapi" && (
            <div className="wire-pair">
              <Field label={t("extCh.field.instanceId")} required={needsInstanceId}>
                <Input
                  value={instanceId}
                  maxLength={160}
                  autoComplete="off"
                  disabled={busy}
                  onChange={(e) => setInstanceId(e.target.value)}
                />
              </Field>
              <Field label={t("extCh.field.clientToken")}>
                <Input
                  type="password"
                  value={clientToken}
                  maxLength={TOKEN_MAX}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                  onChange={(e) => setClientToken(e.target.value)}
                />
              </Field>
            </div>
          )}
          <Field
            label={t(
              provider === "chatwoot" ? "extCh.field.chatwootSigningSecret" : "extCh.field.webhookSecret",
            )}
            hint={t(
              existing
                ? provider === "chatwoot"
                  ? "extCh.field.chatwootSigningSecretEditHint"
                  : "extCh.field.webhookSecretKeepHint"
                : provider === "chatwoot"
                  ? "extCh.field.chatwootSigningSecretHint"
                  : "extCh.field.webhookSecretHint",
            )}
          >
            <Input
              type="password"
              value={webhookSecret}
              maxLength={TOKEN_MAX}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              onChange={(e) => setWebhookSecret(e.target.value)}
            />
          </Field>
          <Field label={t("extCh.field.allowlist")} hint={t("extCh.field.allowlistHint")}>
            <Textarea
              rows={3}
              value={allowlistText}
              disabled={busy}
              placeholder={t("extCh.field.allowlistPlaceholder")}
              onChange={(e) => setAllowlistText(e.target.value)}
            />
          </Field>
          <Switch
            label={t("extCh.field.autoReply")}
            hint={t("extCh.field.autoReplyHint")}
            checked={autoReplyEnabled}
            disabled={busy}
            onCheckedChange={(checked) => setAutoReplyEnabled(checked === true)}
          />
          {failure !== null && !isLost(failure) && (
            <Callout tone="danger" role="alert">
              {describe(failure)}
            </Callout>
          )}
          <div className="section-form__actions">
            <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
              {common("action.cancel")}
            </Button>
            <Button type="submit" variant="primary" disabled={!canSubmit} loading={busy}>
              {t(existing ? "extCh.save" : "extCh.create")}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
