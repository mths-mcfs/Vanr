import { useApiMutation, useApiQuery, useVanrClient } from "@vanr/client/react";
import type { PluginUiSession } from "@vanr/contract";
import { Button, Callout, ErrorState, Icon, Screen, Skeleton, useToast } from "@vanr/ui";
import { ArrowLeft, Puzzle, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppLink, useRouteParams } from "../../../app/navigation.tsx";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import { useClock } from "../../../platform/clock.tsx";
import {
  dispatchBridgeRequest,
  injectPluginCsp,
  PLUGIN_BRIDGE_PROTOCOL,
  parseBridgeMessage,
  readThemeVars,
} from "./bridge.ts";

export function PluginHostScreen() {
  const { workspaceId, pluginId } = useRouteParams("pluginView");
  const t = useMessages("control");
  const common = useMessages("common");
  const describe = useErrorMessage("control");
  const client = useVanrClient();
  const clock = useClock();
  const toast = useToast();

  const pluginQuery = useApiQuery("getPlugin", { workspaceId, pluginId });
  const createSession = useApiMutation("createPluginUiSession");
  const [session, setSession] = useState<PluginUiSession | null>(null);
  const [sessionError, setSessionError] = useState<unknown>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [loadingSession, setLoadingSession] = useState(true);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const requestSeqRef = useRef(0);
  const activePortRef = useRef<MessagePort | null>(null);
  const handshakedKeyRef = useRef<string | null>(null);
  const mutateSessionRef = useRef(createSession.mutateAsync);
  mutateSessionRef.current = createSession.mutateAsync;

  const retireBridgePort = useCallback(() => {
    const port = activePortRef.current;
    if (port !== null) {
      port.onmessage = null;
      port.close();
      activePortRef.current = null;
    }
  }, []);

  useEffect(() => {
    const requestKey = `${workspaceId}:${pluginId}:${reloadNonce}`;
    const seq = ++requestSeqRef.current;
    let cancelled = false;
    retireBridgePort();
    handshakedKeyRef.current = null;
    setSession(null);
    setSessionError(null);
    setLoadingSession(true);
    void mutateSessionRef
      .current({ workspaceId, pluginId })
      .then((next) => {
        if (cancelled || seq !== requestSeqRef.current || !requestKey) return;
        setSession(next);
      })
      .catch((err) => {
        if (cancelled || seq !== requestSeqRef.current) return;
        setSession(null);
        setSessionError(err);
      })
      .finally(() => {
        if (cancelled || seq !== requestSeqRef.current) return;
        setLoadingSession(false);
      });
    return () => {
      cancelled = true;
      retireBridgePort();
    };
  }, [pluginId, reloadNonce, retireBridgePort, workspaceId]);

  const reload = () => {
    setReloadNonce((n) => n + 1);
  };

  const sendTheme = useCallback(() => {
    const port = activePortRef.current;
    if (port === null) return;
    port.postMessage({
      protocol: PLUGIN_BRIDGE_PROTOCOL,
      type: "theme.sync",
      payload: { vars: readThemeVars() },
    });
  }, []);

  useEffect(() => {
    if (session === null) return;
    const observer = new MutationObserver(() => sendTheme());
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme", "data-accent"],
    });
    return () => observer.disconnect();
  }, [sendTheme, session]);

  const onFrameLoad = useCallback(() => {
    if (session === null) return;
    const sessionKey = `${session.sessionToken}:${reloadNonce}`;
    if (handshakedKeyRef.current === sessionKey) {
      retireBridgePort();
      return;
    }
    const frameWindow = iframeRef.current?.contentWindow;
    if (!frameWindow) return;
    retireBridgePort();
    handshakedKeyRef.current = sessionKey;
    const channel = new MessageChannel();
    const port = channel.port1;
    const callOptions = { headers: { "x-vanr-plugin-session": session.sessionToken } };
    port.onmessage = (event: MessageEvent) => {
      if (activePortRef.current !== port) return;
      const req = parseBridgeMessage(event.data);
      if (req === null) return;
      if (req.type === "bridge.ready") {
        sendTheme();
        return;
      }
      if (!req.id) return;
      const replyId = req.id;
      void dispatchBridgeRequest(
        session,
        req,
        {
          getContext: () => ({
            workspaceId,
            pluginId: session.installationId,
            pluginSlug: session.pluginSlug,
            pluginName: session.pluginName,
          }),
          listKv: () =>
            client.api.listPluginKv({ workspaceId, pluginId: session.installationId }, callOptions),
          getKv: async (key) => {
            const entries = await client.api.listPluginKv(
              { workspaceId, pluginId: session.installationId },
              callOptions,
            );
            return entries.find((entry) => entry.key === key)?.value ?? null;
          },
          setKv: (key, value) =>
            client.api.putPluginKv(
              {
                workspaceId,
                pluginId: session.installationId,
                kvKey: key,
                body: { value },
              },
              callOptions,
            ),
          deleteKv: (key) =>
            client.api.deletePluginKv(
              {
                workspaceId,
                pluginId: session.installationId,
                kvKey: key,
              },
              callOptions,
            ),
          invokeTool: (tool, args) =>
            client.api.invokePluginTool(
              {
                workspaceId,
                pluginId: session.installationId,
                body: { tool, args },
              },
              callOptions,
            ),
          toast: (title) => toast.push({ tone: "info", title }),
        },
        clock.now(),
      )
        .then((result) => {
          if (activePortRef.current === port) {
            port.postMessage({ protocol: PLUGIN_BRIDGE_PROTOCOL, id: replyId, result });
          }
        })
        .catch((err) => {
          if (activePortRef.current === port) {
            const message = err instanceof Error ? err.message : String(err);
            port.postMessage({ protocol: PLUGIN_BRIDGE_PROTOCOL, id: replyId, error: message });
          }
        });
    };
    port.start();
    activePortRef.current = port;
    frameWindow.postMessage(
      {
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "bridge.init",
        payload: { vars: readThemeVars() },
      },
      "*",
      [channel.port2],
    );
  }, [client, clock, reloadNonce, retireBridgePort, sendTheme, session, toast, workspaceId]);

  const srcDoc = useMemo(() => (session?.html ? injectPluginCsp(session.html) : undefined), [session?.html]);

  const title = session?.title ?? pluginQuery.data?.name ?? t("plugins.installedTitle");
  const subtitle = session?.description ?? pluginQuery.data?.description ?? null;

  return (
    <Screen width="wide" className="plugin-host">
      <header className="plugin-host__head">
        <div className="plugin-host__title-wrap">
          <AppLink
            className="plugin-host__back"
            route="settings"
            params={{ workspaceId, section: "plugins" }}
          >
            <Icon icon={ArrowLeft} size="sm" />
            {t("plugins.host.back")}
          </AppLink>
          <div className="plugin-host__identity">
            <Icon icon={Puzzle} size="md" />
            <div>
              <h1 className="page__title">{title}</h1>
              {subtitle && <p className="page__muted">{subtitle}</p>}
            </div>
          </div>
        </div>
        <div className="plugin-host__actions">
          <Button size="sm" variant="quiet" loading={createSession.isPending} onClick={reload}>
            <Icon icon={RefreshCw} size="sm" />
            {t("plugins.host.reload")}
          </Button>
        </div>
      </header>

      <p className="plugin-host__notice">{t("plugins.host.sandboxNotice")}</p>

      {loadingSession && session === null ? (
        <div className="page__loading" aria-busy="true">
          <span className="vr-visually-hidden" role="status">
            {common("state.loading")}
          </span>
          <Skeleton shape="block" />
        </div>
      ) : sessionError !== null ? (
        <ErrorState
          title={t("plugins.host.failed")}
          description={describe(sessionError)}
          action={<Button onClick={reload}>{common("action.retry")}</Button>}
        />
      ) : session === null || srcDoc === undefined ? (
        <Callout tone="info">{t("plugins.host.noUi")}</Callout>
      ) : (
        <div className="plugin-host__stage">
          <iframe
            key={`${session.installationId}-${reloadNonce}`}
            ref={iframeRef}
            className="plugin-host__frame"
            title={session.title}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            srcDoc={srcDoc}
            onLoad={onFrameLoad}
          />
        </div>
      )}
    </Screen>
  );
}
