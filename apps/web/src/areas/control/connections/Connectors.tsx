// The Connectors section of the settings: each service, own MCP server and GitHub account connected to
// the workspace is a group of its own (what it is, what it gives, its state, then its facts and what can
// be done with it), and everything that can be connected but is not yet is one group of rows ending in
// Connect. A sign-in on the service may need a key, or both. A sign-in or an install on another site
// comes back to this section with its outcome in the address, which is read once, said in a toast and
// cleared. Only someone who may configure the workspace opens this section.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Connection, ConnectorDef } from "@vanr/contract";
import {
  Button,
  Callout,
  ConfirmDialog,
  Dialog,
  DialogContent,
  Field,
  Group,
  GroupActions,
  IdentityRow,
  Input,
  Row,
  useToast,
} from "@vanr/ui";
import {
  Bug,
  Code,
  CreditCard,
  FileText,
  GitBranch,
  type LucideIcon,
  Plug,
  SquareKanban,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { z } from "zod";
import { AppLink, useGo, useRouteParams, useSearch } from "../../../app/navigation.tsx";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { useOutcome } from "../shared.tsx";
import { MailReturn } from "./DataSources.tsx";
import { useGitHubApp } from "./GitHub.tsx";
import { useOwnServers } from "./OwnServers.tsx";
import {
  ADDRESS_MAX,
  comeBackTo,
  isLost,
  KEY_MAX,
  KEY_MIN,
  Layout,
  leaveFor,
  MarkTile,
  type Part,
  PartError,
  SECRET,
  useForgetOnLoss,
  useLatch,
  useReturnFocus,
} from "./shared.tsx";

const CONNECTOR_READS = ["listConnectors", "getConnectorCatalog"] as const;

export function ConnectorsSection() {
  const { workspaceId } = useRouteParams("settings");
  const [reviewing, setReviewing] = useState<string | null>(null);
  const offersId = useId();
  const parts = [
    useServices(workspaceId, offersId),
    useOwnServers({ workspaceId, reviewing, onReview: setReviewing, offersId }),
    useGitHubApp(workspaceId, offersId),
  ];
  return (
    <Layout
      parts={parts}
      offersId={offersId}
      before={<ComeBack workspaceId={workspaceId} onServerBack={setReviewing} />}
    />
  );
}

/* ---------- the way back from a sign-in or an install ---------- */

const Back = z.object({
  connected: z.string().optional(),
  connector_error: z.string().optional(),
  github_app: z.string().optional(),
});
const NOTHING_BACK: z.infer<typeof Back> = {};
const NO_MAIL: z.infer<typeof MailReturn> = {};
// What the server's callbacks say (integrations/connectors.ts, github-app.ts); anything else reads as
// the generic failure.
const SIGN_IN_FAILURES = [
  "state",
  "gone",
  "issuer",
  "denied",
  "access_denied",
  "tools",
  "exists",
  "token",
] as const;
const INSTALL_OUTCOMES = ["installed", "error", "unverified", "taken"] as const;

function ComeBack({
  workspaceId,
  onServerBack,
}: {
  workspaceId: string;
  onServerBack: (id: string) => void;
}) {
  const t = useMessages("control");
  const toast = useToast();
  const go = useGo();
  const back = useSearch(Back, NOTHING_BACK);
  const catalog = useApiQuery("getConnectorCatalog", {});
  const mail = useSearch(MailReturn, NO_MAIL);
  const said = useRef(false);
  // The server sends a hosted mail sign-in back here; mailboxes are in Data sources, so it goes on there.
  useEffect(() => {
    if (mail.mail_connected === undefined && mail.mail_error === undefined) return;
    void go(
      "settings",
      { workspaceId, section: "data-sources" },
      { replace: true, search: { mail_connected: mail.mail_connected, mail_error: mail.mail_error } },
    );
  }, [mail, go, workspaceId]);
  const servers = useApiQuery("getConnectorCustom", { workspaceId });
  // The address only says what came back; the name shown is the catalog's or the workspace's own, never
  // the address's, so a crafted link can't announce a connection that isn't there.
  const ownServer = back.connected?.startsWith("custom:") === true;
  const named =
    back.connected === undefined ||
    (ownServer
      ? servers.data !== undefined || servers.isError
      : catalog.data !== undefined || catalog.isError);
  useEffect(() => {
    if (said.current || !named) return;
    const { connected, connector_error: failed, github_app: install } = back;
    if (connected === undefined && failed === undefined && install === undefined) return;
    said.current = true;
    if (connected !== undefined && ownServer) {
      const server = servers.data?.find((each) => each.id === connected.slice("custom:".length));
      if (server === undefined) toast.push({ tone: "info", title: t("back.unknown") });
      else {
        toast.push({ tone: "success", title: t("back.serverConnected") });
        onServerBack(server.id);
      }
    } else if (connected !== undefined) {
      // Only a service this server offers can have just been connected.
      const service = catalog.data?.connectors.find((each) => each.id === connected && each.available)?.label;
      toast.push(
        service === undefined
          ? { tone: "info", title: t("back.unknown") }
          : { tone: "success", title: t("back.connected", { service }) },
      );
    }
    if (failed !== undefined) {
      const known = SIGN_IN_FAILURES.find((each) => each === failed);
      toast.push({
        tone: "danger",
        title: t(known === undefined ? "back.failed.other" : `back.failed.${known}`),
      });
    }
    if (install !== undefined) {
      const known = INSTALL_OUTCOMES.find((each) => each === install) ?? "error";
      toast.push({
        tone: known === "installed" ? "success" : "danger",
        title: t(`back.github.${known}`),
      });
    }
    void go("settings", { workspaceId, section: "connectors" }, { replace: true });
  }, [back, named, ownServer, catalog.data, servers.data, go, onServerBack, t, toast, workspaceId]);
  return null;
}

/* ---------- the services ---------- */

/** A service's mark: GitHub's branch, or what its kind of work looks like. */
function markOf(def: ConnectorDef): LucideIcon {
  if (def.id === "github") return GitBranch;
  if (def.id === "sentry") return Bug;
  const byCategory: Record<string, LucideIcon> = {
    dev: Code,
    work: SquareKanban,
    docs: FileText,
    finance: CreditCard,
  };
  return byCategory[def.category] ?? Plug;
}

type Asking = { def: ConnectorDef; again: boolean };

function useServices(workspaceId: string, offersId: string): Part {
  const t = useMessages("control");
  const { locale } = useLocale();
  const when = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const outcome = useOutcome();
  const latch = useLatch();
  const focus = useReturnFocus(offersId);
  const forget = useForgetOnLoss(workspaceId, CONNECTOR_READS);
  const catalog = useApiQuery("getConnectorCatalog", {});
  const connections = useApiQuery("listConnectors", { workspaceId });
  const [asking, setAsking] = useState<Asking | null>(null);
  const [removing, setRemoving] = useState<{ connection: Connection; service: string } | null>(null);
  const invalidates = () => [{ method: "listConnectors" as const, args: { workspaceId } }];
  const remove = useApiMutation("deleteConnector", { invalidates });
  const widen = useApiMutation("createConnectorScope");
  const ask = (def: ConnectorDef, again: boolean) => {
    focus.remember();
    setAsking({ def, again });
  };

  const overlays = (
    <>
      {asking !== null && (
        <ConnectDialog
          // Another service, or the same one in another workspace, starts a fresh dialog.
          key={`${workspaceId}/${asking.def.id}`}
          workspaceId={workspaceId}
          def={asking.def}
          again={asking.again}
          onClose={() => setAsking(null)}
          onCloseAutoFocus={focus.onCloseAutoFocus}
        />
      )}
      <ConfirmDialog
        returnFocus={focus.back}
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open && !remove.isPending) setRemoving(null);
        }}
        tone="danger"
        title={t("svc.disconnectTitle", { service: removing?.service ?? "" })}
        description={t("svc.disconnectBody")}
        confirmLabel={t("svc.disconnect")}
        cancelLabel={t("wire.keep")}
        confirming={remove.isPending}
        onConfirm={() => {
          const target = removing;
          if (target === null) return;
          latch(() =>
            remove.mutateAsync({ workspaceId, connectorId: target.connection.id }).then(
              () => {
                setRemoving(null);
                outcome.done(t("svc.disconnected", { service: target.service }));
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
    </>
  );

  if (catalog.isPending || connections.isPending)
    return { kind: "services", pending: true, groups: null, offers: [], overlays };
  if (catalog.isError || connections.isError)
    return {
      kind: "services",
      pending: false,
      groups: (
        <PartError
          title={t("svc.failed")}
          error={catalog.error ?? connections.error}
          onRetry={() => void Promise.all([catalog.refetch(), connections.refetch()])}
        />
      ),
      offers: [],
      overlays,
    };

  // The server lets a workspace connect a service more than once (a sign-in that stopped working is
  // not renewed in place, a new one is made): every connection gets its own group and its own controls.
  const byService = new Map<string, Connection[]>();
  for (const each of connections.data)
    byService.set(each.connector, [...(byService.get(each.connector) ?? []), each]);

  const groups = catalog.data.connectors.flatMap((def) => {
    const own = byService.get(def.id) ?? [];
    const connectable = def.available && def.authMethods.length > 0;
    const working = own.some((each) => each.status === "active");
    return own.map((connection) => {
      // Two connections of one service with the same name are told apart by when they were made.
      const since = t("svc.since", { date: when.format(new Date(connection.createdAt)) });
      const base =
        connection.accountDisplayName ??
        (own.length > 1 && connection.label === def.label ? since : connection.label);
      // With more than one connection of the service, each name ends with its place in the list:
      // two names can't end with the same place, so no two groups or buttons share a name.
      const who = own.length > 1 ? t("svc.nth", { name: base, n: own.indexOf(connection) + 1 }) : base;
      const refused = connection.status === "reauth_required";
      return (
        <Group
          key={connection.id}
          role="group"
          aria-label={own.length > 1 ? t("svc.groupNamed", { service: def.label, account: who }) : def.label}
        >
          <IdentityRow
            tile={<MarkTile icon={markOf(def)} />}
            name={def.label}
            nameAs="h3"
            description={refused ? t("svc.reauthBody") : def.description}
            value={t(refused ? "svc.reauth" : "svc.connected")}
            valueTone={refused ? "decision" : "muted"}
          />
          {connection.accountDisplayName != null && (
            <Row kind="property" title={t("svc.accountTitle")} value={connection.accountDisplayName} />
          )}
          <Row
            kind="property"
            title={t("svc.sinceTitle")}
            value={when.format(new Date(connection.createdAt))}
          />
          {connection.scopeRequest != null && (
            <Row
              kind="property"
              title={t("svc.moreAskedTitle")}
              value={t("svc.moreAskedValue", {
                scope: connection.scopeRequest.scope,
                tool: connection.scopeRequest.tool,
              })}
              valueTone="decision"
            />
          )}
          {refused && (
            <Row
              kind="property"
              title={t("svc.toAccess")}
              link={<AppLink route="settings" params={{ workspaceId, section: "access" }} />}
            />
          )}
          <GroupActions>
            <Button
              variant="quiet"
              aria-label={
                own.length > 1
                  ? t("svc.disconnectOne", { service: def.label, account: who })
                  : t("svc.disconnectNamed", { service: def.label })
              }
              onClick={() => {
                focus.remember();
                setRemoving({ connection, service: def.label });
              }}
            >
              {t("svc.disconnect")}
            </Button>
            {connection.scopeRequest != null && (
              <Button
                variant="primary"
                loading={widen.isPending && widen.variables?.connectorId === connection.id}
                disabled={widen.isPending}
                onClick={() =>
                  latch(() =>
                    widen
                      .mutateAsync({
                        workspaceId,
                        connectorId: connection.id,
                        body: { nextPath: comeBackTo(workspaceId, "connectors") },
                      })
                      .then(
                        (answer) => leaveFor(answer.consentUrl),
                        (error: unknown) => {
                          forget(error);
                          outcome.failed(error);
                        },
                      ),
                  )
                }
              >
                {t("svc.grantMore")}
              </Button>
            )}
            {refused && !working && connectable && (
              <Button variant="primary" onClick={() => ask(def, true)}>
                {t("svc.reconnect")}
              </Button>
            )}
          </GroupActions>
        </Group>
      );
    });
  });

  const offers = catalog.data.connectors
    .filter((def) => !byService.has(def.id))
    .map((def) => {
      const connectable = def.available && def.authMethods.length > 0;
      return (
        <Row
          key={def.id}
          leading={<MarkTile icon={markOf(def)} size="sm" />}
          title={def.label}
          detail={def.description}
          value={!def.available ? t("svc.later") : connectable ? undefined : t("svc.builtIn")}
          trailing={
            connectable ? (
              <Button
                size="sm"
                variant="quiet"
                aria-label={t("conn.connectNamed", { name: def.label })}
                onClick={() => ask(def, false)}
              >
                {t("svc.connect")}
              </Button>
            ) : undefined
          }
        />
      );
    });

  return { kind: "services", pending: false, groups, offers, overlays };
}

/**
 * Connects one service: a sign-in on the service, a key, or the choice of either. A service that asks
 * for its server's address gets that field too. The key lives only in this dialog: it is sent once and
 * never kept anywhere once the dialog closes.
 */
function ConnectDialog({
  workspaceId,
  def,
  again,
  onClose,
  onCloseAutoFocus,
}: {
  workspaceId: string;
  def: ConnectorDef;
  again: boolean;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const t = useMessages("control");
  const common = useMessages("common");
  const describe = useErrorMessage("control");
  const outcome = useOutcome();
  const latch = useLatch();
  const forget = useForgetOnLoss(workspaceId, CONNECTOR_READS);
  const [key, setKey] = useState("");
  const [address, setAddress] = useState("");
  const invalidates = () => [{ method: "listConnectors" as const, args: { workspaceId } }];
  const withKey = useApiMutation("createConnector", { ...SECRET, invalidates });
  const signIn = useApiMutation("startConnectorOauth");
  const byKey = def.authMethods.includes("api_key");
  const bySignIn = def.authMethods.includes("oauth");
  const trimmedKey = key.trim();
  const keyShort = trimmedKey !== "" && trimmedKey.length < KEY_MIN;
  const needsAddress = def.askServerUrl && address.trim() === "";
  const busy = withKey.isPending || signIn.isPending;
  const failure = withKey.error ?? signIn.error;
  const serverUrl = def.askServerUrl ? { serverUrl: address.trim() } : {};
  const fail = (error: unknown) => {
    forget(error);
    if (isLost(error)) {
      onClose();
      outcome.failed(error);
    }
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
        title={t(again ? "svc.reconnectTitle" : "svc.connectTitle", { service: def.label })}
        description={t(bySignIn && byKey ? "svc.eitherWay" : bySignIn ? "svc.signInOnly" : "svc.keyOnly", {
          service: def.label,
        })}
      >
        <div className="section-form">
          {def.askServerUrl && (
            <Field label={t("svc.address")} hint={t("svc.addressHint", { service: def.label })} required>
              <Input
                type="url"
                value={address}
                maxLength={ADDRESS_MAX}
                autoComplete="off"
                placeholder="https://"
                disabled={busy}
                onChange={(event) => setAddress(event.target.value)}
              />
            </Field>
          )}
          {bySignIn && (
            <div className="wire-way">
              <Button
                variant="primary"
                disabled={needsAddress || (busy && !signIn.isPending)}
                loading={signIn.isPending}
                onClick={() =>
                  latch(() =>
                    signIn
                      .mutateAsync({
                        workspaceId,
                        connectorId: def.id,
                        body: { nextPath: comeBackTo(workspaceId, "connectors"), ...serverUrl },
                      })
                      .then((answer) => leaveFor(answer.consentUrl), fail),
                  )
                }
              >
                {t("svc.signIn", { service: def.label })}
              </Button>
            </div>
          )}
          {byKey && (
            <form
              className="section-form wire-way"
              aria-label={t("svc.keyForm", { service: def.label })}
              onSubmit={(event) => {
                event.preventDefault();
                if (trimmedKey.length < KEY_MIN || needsAddress) return;
                latch(() =>
                  withKey
                    .mutateAsync({
                      workspaceId,
                      body: { connector: def.id, apiKey: trimmedKey, ...serverUrl },
                    })
                    .then(() => {
                      setKey("");
                      withKey.reset();
                      outcome.done(t("svc.connectedToast", { service: def.label }));
                      onClose();
                    }, fail),
                );
              }}
            >
              <Field
                label={t("svc.key")}
                hint={t("svc.keyHint", { min: KEY_MIN })}
                error={keyShort ? t("svc.keyShort", { min: KEY_MIN }) : undefined}
              >
                <Input
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={key}
                  maxLength={KEY_MAX}
                  disabled={busy}
                  onChange={(event) => setKey(event.target.value)}
                />
              </Field>
              <div className="section-form__actions">
                <Button
                  type="submit"
                  variant={bySignIn ? "secondary" : "primary"}
                  disabled={trimmedKey.length < KEY_MIN || needsAddress || (busy && !withKey.isPending)}
                  loading={withKey.isPending}
                >
                  {t("svc.useKey")}
                </Button>
              </div>
            </form>
          )}
          {failure !== null && !isLost(failure) && (
            <Callout tone="danger" role="alert">
              {describe(failure)}
            </Callout>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
