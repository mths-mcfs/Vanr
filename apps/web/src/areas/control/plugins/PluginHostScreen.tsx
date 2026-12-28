import { ApiError } from "@vanr/client";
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
  createBridgeNonce,
  dispatchBridgeRequest,
  injectPluginCsp,
  PLUGIN_BRIDGE_PROTOCOL,
  parseBridgeHello,
  parseBridgeMessage,
  readThemeVars,
} from "./bridge.ts";

type RetireReason = "expired" | "revoked" | "navigated";

function isSessionRejection(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  if (err.status === 401 || err.status === 404) return true;
  return err.status === 403 && /session|paused|no longer declares a ui/i.test(err.message);
}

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
  const [sessionState, setSessionState] = useState<{
    session: PluginUiSession;
    nonce: string;
  } | null>(null);
  const session = sessionState?.session ?? null;
  const [sessionError, setSessionError] = useState<unknown>(null);
  const [retiredReason, setRetiredReason] = useState<RetireReason | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [loadingSession, setLoadingSession] = useState(true);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const requestSeqRef = useRef(0);
  const activePortRef = useRef<MessagePort | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const expectedNonceRef = useRef<string | null>(null);
  const handshakedRef = useRef(false);
  const authenticatedRef = useRef(false);
  const retiredRef = useRef(false);
  const frameLoadCountRef = useRef(0);
  const mutateSessionRef = useRef(createSession.mutateAsync);
  mutateSessionRef.current = createSession.mutateAsync;

  const retireBridgePort = useCallback((reason?: RetireReason) => {
    retiredRef.current = true;
    authenticatedRef.current = false;
    expectedNonceRef.current = null;
    const controller = abortRef.current;
    if (controller !== null) {
      controller.abort();
      abortRef.current = null;
    }
    const port = activePortRef.current;
    if (port !== null) {
      port.onmessage = null;
      port.close();
      activePortRef.current = null;
    }
    if (reason !== undefined) {
      setRetiredReason(reason);
    }
  }, []);

  useEffect(() => {
    const requestKey = `${workspaceId}:${pluginId}:${reloadNonce}`;
    const seq = ++requestSeqRef.current;
    let cancelled = false;
    retireBridgePort();
    handshakedRef.current = false;
    frameLoadCountRef.current = 0;
    setRetiredReason(null);
    setSessionState(null);
    setSessionError(null);
    setLoadingSession(true);
    void mutateSessionRef
      .current({ workspaceId, pluginId })
      .then((next) => {
        if (cancelled || seq !== requestSeqRef.current || !requestKey) return;
        setSessionState({ session: next, nonce: createBridgeNonce() });
      })
      .catch((err) => {
        if (cancelled || seq !== requestSeqRef.current) return;
        setSessionState(null);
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
    if (port === null || retiredRef.current || !authenticatedRef.current) return;
    port.postMessage({
      protocol: PLUGIN_BRIDGE_PROTOCOL,
      type: "theme.sync",
      payload: { vars: readThemeVars() },
    });
  }, []);

  const initNonce = session?.html && retiredReason === null ? (sessionState?.nonce ?? null) : null;

  const srcDoc = useMemo(
    () => (session?.html && initNonce !== null ? injectPluginCsp(session.html, initNonce) : undefined),
    [initNonce, session?.html],
  );

  useEffect(() => {
    if (session === null || retiredReason !== null) return;
    const expiresMs = Date.parse(session.expiresAt);
    const delay = expiresMs - clock.now();
    if (!Number.isFinite(expiresMs) || delay <= 0) {
      retireBridgePort("expired");
      return;
    }
    return clock.setTimer(() => {
      retireBridgePort("expired");
    }, delay);
  }, [clock, retireBridgePort, retiredReason, session]);

  useEffect(() => {
    if (session === null || retiredReason !== null) return;
    const observer = new MutationObserver(() => sendTheme());
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme", "data-accent"],
    });
    return () => observer.disconnect();
  }, [retiredReason, sendTheme, session]);

  useEffect(() => {
    if (session === null || initNonce === null || retiredReason !== null) return;
    retiredRef.current = false;
    handshakedRef.current = false;
    authenticatedRef.current = false;
    frameLoadCountRef.current = 0;
    expectedNonceRef.current = initNonce;

    const onWindowMessage = (event: MessageEvent) => {
      if (retiredRef.current || handshakedRef.current) return;
      const expected = expectedNonceRef.current;
      if (expected === null) return;
      const frameWindow = iframeRef.current?.contentWindow;
      if (!frameWindow || event.source !== frameWindow) return;
      if (event.origin !== "null") return;
      const hello = parseBridgeHello(event.data);
      if (hello === null || hello.nonce !== expected) return;
      const expiresMs = Date.parse(session.expiresAt);
      if (!Number.isFinite(expiresMs) || expiresMs <= clock.now()) {
        retireBridgePort("expired");
        return;
      }

      handshakedRef.current = true;
      const controller = new AbortController();
      abortRef.current = controller;
      const channel = new MessageChannel();
      const port = channel.port1;
      const callOptions = {
        headers: { "x-vanr-plugin-session": session.sessionToken },
        signal: controller.signal,
      };
      port.onmessage = (portEvent: MessageEvent) => {
        if (activePortRef.current !== port || retiredRef.current) return;
        const now = clock.now();
        if (!Number.isFinite(expiresMs) || expiresMs <= now) {
          retireBridgePort("expired");
          return;
        }
        const req = parseBridgeMessage(portEvent.data);
        if (req === null) return;
        if (!authenticatedRef.current) {
          if (req.type === "bridge.ready" && req.nonce === expected) {
            authenticatedRef.current = true;
            expectedNonceRef.current = null;
            sendTheme();
            return;
          }
          retireBridgePort();
          return;
        }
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
          now,
        )
          .then((result) => {
            if (activePortRef.current !== port || retiredRef.current || !authenticatedRef.current) return;
            if (Date.parse(session.expiresAt) <= clock.now()) {
              retireBridgePort("expired");
              return;
            }
            port.postMessage({ protocol: PLUGIN_BRIDGE_PROTOCOL, id: replyId, result });
          })
          .catch((err) => {
            if (activePortRef.current !== port || retiredRef.current || !authenticatedRef.current) return;
            if (isSessionRejection(err)) {
              retireBridgePort("revoked");
              return;
            }
            if (Date.parse(session.expiresAt) <= clock.now()) {
              retireBridgePort("expired");
              return;
            }
            const message = err instanceof Error ? err.message : String(err);
            port.postMessage({ protocol: PLUGIN_BRIDGE_PROTOCOL, id: replyId, error: message });
          });
      };
      port.start();
      activePortRef.current = port;
      frameWindow.postMessage(
        {
          protocol: PLUGIN_BRIDGE_PROTOCOL,
          type: "bridge.init",
          nonce: expected,
          payload: { vars: readThemeVars() },
        },
        "*",
        [channel.port2],
      );
    };

    window.addEventListener("message", onWindowMessage);
    return () => {
      window.removeEventListener("message", onWindowMessage);
      retireBridgePort();
    };
  }, [client, clock, initNonce, retireBridgePort, retiredReason, sendTheme, session, toast, workspaceId]);

  const onFrameLoad = useCallback(() => {
    frameLoadCountRef.current += 1;
    if (frameLoadCountRef.current > 1) {
      retireBridgePort("navigated");
    }
  }, [retireBridgePort]);

  const title = session?.title ?? pluginQuery.data?.name ?? t("plugins.installedTitle");
  const subtitle = session?.description ?? pluginQuery.data?.description ?? null;

  const retiredDescription =
    retiredReason === "expired"
      ? t("plugins.host.sessionExpired")
      : retiredReason === "revoked"
        ? t("plugins.host.sessionRevoked")
        : retiredReason === "navigated"
          ? t("plugins.host.sessionNavigated")
          : null;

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
      ) : retiredDescription !== null ? (
        <ErrorState
          title={t("plugins.host.failed")}
          description={retiredDescription}
          action={<Button onClick={reload}>{t("plugins.host.reload")}</Button>}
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
            sandbox="allow-scripts allow-forms"
            referrerPolicy="no-referrer"
            srcDoc={srcDoc}
            onLoad={onFrameLoad}
          />
        </div>
      )}
    </Screen>
  );
}
